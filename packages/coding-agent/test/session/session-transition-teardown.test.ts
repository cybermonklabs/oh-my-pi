/**
 * A session transition tears nothing of the outgoing session down before its commit. Until a switch, a reload, a
 * `/new`, a branch, a fork at an entry or a `/btw` branch publishes its journal, the outgoing session keeps its event
 * subscription (events that arrive meanwhile are kept, never dropped), its running jobs, its tool decisions, its
 * queued work, its provider states, its token-rate reading and advisor ledger, and its model cooldowns stay out of
 * the shared registry; a failure before the commit leaves all of them as they were. A commit retires exactly what
 * the outgoing session held: work a hook started during the transition belongs to the session it moved to.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import type { ProviderRequestCapture } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerRpcPersistenceSurface } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { disposalFailures } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { MODEL_COOLDOWN_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import {
	pendingRequestCaptures,
	ProviderRequestCaptureTurn,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { LeftTranscriptWriteError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import {
	A_LATER,
	A_ROOT,
	A_WHOLE,
	B_TEXT,
	BTW_ANSWER,
	BTW_QUESTION,
	outcomeOf,
	writeJournal,
} from "../helpers/transition-journals";

import { LeaseProcess } from "./sql-session-lease-fixture";

/** The cooldown B's journal records: the shared registry holds it only once a switch into B committed. */
const B_COOLDOWN = "anthropic/claude-sonnet-4-5@teardown-probe";

/** The entry of the user turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

/** How many times `text` is written in the journal `file`. */
async function writesIn(file: string | undefined, text: string): Promise<number> {
	if (!file || !fs.existsSync(file)) return 0;
	return (await Bun.file(file).text()).split(text).length - 1;
}

describe("a transition tears nothing of the outgoing session down before its commit", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];
	const releaseJobs: (() => void)[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-teardown-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		// A registry of its own per test: the cooldowns a test writes stay in it.
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterEach(async () => {
		for (const release of releaseJobs.splice(0)) release();
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	/**
	 * The main agent's real session running journal A (both A turns), built as `omp --resume` builds one, with
	 * `extensions` loaded; journal B (B's turn and a model cooldown) in another root.
	 */
	async function runA(tempDir: TempDir, options?: { extensions?: ExtensionFactory[] }) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
		const bManager = await SessionManager.open(b, path.dirname(b), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		bManager.appendCustomEntry(MODEL_COOLDOWN_ENTRY_TYPE, {
			route: B_COOLDOWN,
			untilMs: Date.now() + 3_600_000,
			cause: "teardown probe",
		});
		await bManager.flush();
		await bManager.close();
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
		return { a, b, session, sessionManager };
	}

	/** A running job of the session's agent: its abort signal, and its row's status. */
	async function runningJob(session: AgentSession, label: string) {
		const jobs = session.asyncJobManager;
		if (!jobs) throw new Error("Expected the session's job manager");
		const started = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		releaseJobs.push(() => release.resolve());
		const id = jobs.register(
			"eval",
			label,
			async ({ signal }) => {
				started.resolve(signal);
				await Promise.race([
					release.promise,
					new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())),
				]);
				return "finished";
			},
			{ ownerId: session.getAgentId() },
		);
		const signal = await started.promise;
		return { aborted: () => signal.aborted, status: (): string | undefined => jobs.getJob(id)?.status };
	}

	/** A message the agent emits outside a run, as an external event: the session journals it. */
	function emitted(session: AgentSession, text: string) {
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		const message = { ...createAssistantMessage(text), api: model.api, provider: model.provider, model: model.id };
		session.agent.emitExternalEvent({ type: "message_end", message });
	}

	/**
	 * What the outgoing session holds before a transition, made observable: a running job, a forced tool choice, the
	 * permission cache's clears, a provider state and whether it closed, the token-rate meter's resets and seeds, the
	 * advisor ledger, the decision the commit reconciler heard.
	 */
	async function outgoingState(session: AgentSession) {
		const job = await runningJob(session, "outgoing job");
		session.setForcedToolChoice("read");
		const permissionClears = spyOn(SessionTools.prototype, "clearAcpPermissionDecisions");
		const providerState = { close: vi.fn() };
		session.agent.providerSessionState?.set("teardown-probe", providerState as never);
		const tokenRateWrites = [spyOn(session.tokenRate, "reset"), spyOn(session.tokenRate, "seed")];
		session.restoreInitialAdvisorCosts(new Map([["", 0.5]]));
		const advisorResets = [
			spyOn(SessionAdvisors.prototype, "resetSessionState"),
			spyOn(SessionAdvisors.prototype, "resetAllRuntimes"),
		];
		const decisions: string[] = [];
		session.setSessionBeforeSwitchReconciler(async () => {});
		// Optional: the same test also runs against a build without it (its red run).
		session.setSessionCommitReconciler?.(async outcome => {
			decisions.push(outcome);
		});
		return () => ({
			jobAborted: job.aborted(),
			jobStatus: job.status(),
			forcedToolChoice: session.toolChoiceQueue.inspect().includes("user-force"),
			permissionClears: permissionClears.mock.calls.length,
			providerStateKept: session.agent.providerSessionState?.get("teardown-probe") === providerState,
			providerStateClosed: providerState.close.mock.calls.length,
			tokenRateWrites: tokenRateWrites.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
			advisorCost: session.getAdvisorCost(),
			advisorResets: advisorResets.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
			cooldownInRegistry: modelRegistry.isSelectorSuppressed(B_COOLDOWN),
			decisions: [...decisions],
		});
	}

	const KEPT = {
		jobAborted: false,
		jobStatus: "running",
		forcedToolChoice: true,
		permissionClears: 0,
		providerStateKept: true,
		providerStateClosed: 0,
		tokenRateWrites: 0,
		advisorCost: 0.5,
		advisorResets: 0,
		cooldownInRegistry: false,
	};

	describe("a switch", () => {
		/** Fail the next memory reset for a new transcript: past the hooks, the install and the provider staging. */
		function failLate(): void {
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
				throw new Error("injected late failure");
			});
		}

		/** Fail right after the manager moved to B, before anything reads it. */
		function failAtOpen(session: AgentSession): void {
			// The caller does not pass its manager. The session's manager is the same object, so the cast reaches its writers.
			const manager = session.sessionManager as SessionManager;
			const setSessionFile = manager.setSessionFile.bind(manager);
			spyOn(manager, "setSessionFile").mockImplementationOnce(async (...args) => {
				await setSessionFile(...args);
				throw new Error("injected failure at the open");
			});
		}

		it.each([
			["at the open", "injected failure at the open", failAtOpen],
			["late", "injected late failure", () => failLate()],
		] as const)(
			"that fails %s keeps every piece of A, and the events kept meanwhile land in A once",
			async (_when, failure, arm) => {
				using tempDir = TempDir.createSync("@omp-teardown-switch-fail-");
				const live: { session?: AgentSession } = {};
				// An event the agent emits while the switch runs, from its session_switch hook (late failure only).
				const hook: ExtensionFactory = pi => {
					pi.on("session_switch", async () => {
						if (live.session) emitted(live.session, "MARK_DURING_SWITCH");
					});
				};
				const { a, b, session } = await runA(tempDir, { extensions: [hook] });
				live.session = session;
				const state = await outgoingState(session);
				arm(session);
				const outcome = await outcomeOf(session.switchSession(b));
				emitted(session, "MARK_AFTER_FAILURE");
				await session.settleInFlightMessagePersistence();
				await session.sessionManager.flush();
				expect({
					outcome,
					manager: session.sessionManager.getSessionFile(),
					state: state(),
					during: { a: await writesIn(a, "MARK_DURING_SWITCH"), b: await writesIn(b, "MARK_DURING_SWITCH") },
					after: { a: await writesIn(a, "MARK_AFTER_FAILURE"), b: await writesIn(b, "MARK_AFTER_FAILURE") },
				}).toEqual({
					outcome: `failed: ${failure}`,
					manager: a,
					state: { ...KEPT, decisions: ["rolledBack"] },
					during: { a: _when === "late" ? 1 : 0, b: 0 },
					after: { a: 1, b: 0 },
				});
			},
		);

		it("that commits retires what A held, keeps a job its hook started, and writes an event kept during it to A once", async () => {
			using tempDir = TempDir.createSync("@omp-teardown-switch-commit-");
			const live: { session?: AgentSession } = {};
			let hookJob: Awaited<ReturnType<typeof runningJob>> | undefined;
			const hook: ExtensionFactory = pi => {
				pi.on("session_switch", async () => {
					if (!live.session) return;
					hookJob = await runningJob(live.session, "hook job");
					emitted(live.session, "MARK_DURING_SWITCH");
				});
			};
			const { a, b, session } = await runA(tempDir, { extensions: [hook] });
			live.session = session;
			const state = await outgoingState(session);
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const after = state();
			expect({
				manager: session.sessionManager.getSessionFile(),
				job: { aborted: after.jobAborted, status: after.jobStatus },
				hookJob: { aborted: hookJob?.aborted(), status: hookJob?.status() },
				forcedToolChoice: after.forcedToolChoice,
				permissionClears: after.permissionClears > 0,
				provider: { kept: after.providerStateKept, closed: after.providerStateClosed },
				tokenRateWritten: after.tokenRateWrites > 0,
				advisorsReset: after.advisorResets > 0,
				cooldownInRegistry: after.cooldownInRegistry,
				decisions: after.decisions,
				during: { a: await writesIn(a, "MARK_DURING_SWITCH"), b: await writesIn(b, "MARK_DURING_SWITCH") },
				agentHoldsIt: JSON.stringify(session.state.messages).includes("MARK_DURING_SWITCH"),
			}).toEqual({
				manager: b,
				job: { aborted: true, status: "cancelled" },
				hookJob: { aborted: false, status: "running" },
				forcedToolChoice: false,
				permissionClears: true,
				provider: { kept: false, closed: 1 },
				tokenRateWritten: true,
				advisorsReset: true,
				cooldownInRegistry: true,
				decisions: ["committed"],
				during: { a: 1, b: 0 },
				agentHoldsIt: false,
			});
		});

		it("that fails past the point the tool decisions were cleared keeps them", async () => {
			using tempDir = TempDir.createSync("@omp-teardown-switch-tools-");
			const { b, session } = await runA(tempDir);
			const state = await outgoingState(session);
			spyOn(SessionTools.prototype, "followBranchDeclarations").mockImplementationOnce(() => {
				throw new Error("injected failure past the tool cleanup");
			});
			expect({ outcome: await outcomeOf(session.switchSession(b)), state: state() }).toEqual({
				outcome: "failed: injected failure past the tool cleanup",
				state: { ...KEPT, decisions: ["rolledBack"] },
			});
		});

		/** A's journal with a turn appended on disk after its leaf: a reload of it finds a changed conversation. */
		async function changeOnDisk(session: AgentSession, a: string): Promise<void> {
			await session.sessionManager.flush();
			const entry = {
				type: "message",
				id: "c0ffee02",
				parentId: session.sessionManager.getLeafId(),
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "MARK_RELOADED_TURN", timestamp: Date.now() },
			};
			await fs.promises.appendFile(a, `${JSON.stringify(entry)}\n`);
		}

		it.each([
			["fails late keeps", true],
			["commits retires", false],
		] as const)("a changed-history reload that %s A's tool decisions and provider states", async (_case, fails) => {
			using tempDir = TempDir.createSync("@omp-teardown-reload-");
			const { a, session } = await runA(tempDir);
			const state = await outgoingState(session);
			await changeOnDisk(session, a);
			if (fails) {
				spyOn(SessionTools.prototype, "followBranchDeclarations").mockImplementationOnce(() => {
					throw new Error("injected failure past the tool cleanup");
				});
			}
			const outcome = await outcomeOf(session.switchSession(a));
			const after = state();
			if (fails) {
				expect({ outcome, state: after }).toEqual({
					outcome: "failed: injected failure past the tool cleanup",
					state: { ...KEPT, decisions: ["rolledBack"] },
				});
				return;
			}
			// The control: the reload did find the changed conversation, so it cleared and closed what the failed one kept.
			expect({
				outcome,
				reloadedTurn: JSON.stringify(session.state.messages).includes("MARK_RELOADED_TURN"),
				forcedToolChoice: after.forcedToolChoice,
				provider: { kept: after.providerStateKept, closed: after.providerStateClosed },
				decisions: after.decisions,
			}).toEqual({
				outcome: "ran: true",
				reloadedTurn: true,
				forcedToolChoice: false,
				provider: { kept: false, closed: 1 },
				decisions: ["committed"],
			});
		});
	});

	describe("/new", () => {
		it.each([
			[
				"its new journal fails to open",
				"injected open failure",
				(session: AgentSession) =>
					spyOn(session.sessionManager as SessionManager, "newSession").mockImplementationOnce(async () => {
						throw new Error("injected open failure");
					}),
			],
			[
				"its advisor recorders fail to detach",
				"injected recorder failure",
				() =>
					spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async () => {
						throw new Error("injected recorder failure");
					}),
			],
		] as const)("whose %s keeps A's journal, job, provider states and subscription", async (_case, failure, arm) => {
			using tempDir = TempDir.createSync("@omp-teardown-new-fail-");
			const { a, session } = await runA(tempDir);
			const state = await outgoingState(session);
			arm(session);
			const outcome = await outcomeOf(session.newSession());
			emitted(session, "MARK_AFTER_FAILURE");
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const after = state();
			expect({
				outcome,
				manager: session.sessionManager.getSessionFile(),
				job: { aborted: after.jobAborted, status: after.jobStatus },
				provider: { kept: after.providerStateKept, closed: after.providerStateClosed },
				eventInA: await writesIn(a, "MARK_AFTER_FAILURE"),
				transitioning: session.isSessionTransitioning,
			}).toEqual({
				outcome: `failed: ${failure}`,
				manager: a,
				job: { aborted: false, status: "running" },
				provider: { kept: true, closed: 0 },
				eventInA: 1,
				transitioning: false,
			});
		});

		// The failure comes after the publish, the /new's commit: it resolves on the new journal (and reports the failure)
		// rather than reject, which told the caller the session stayed on A.
		it("that fails after it published stays on the new journal, resolves, and the journal takes the next event once", async () => {
			using tempDir = TempDir.createSync("@omp-teardown-new-late-");
			const { a, session } = await runA(tempDir);
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
				throw new Error("injected failure after the publish");
			});
			const outcome = await outcomeOf(session.newSession());
			const created = session.sessionManager.getSessionFile();
			emitted(session, "MARK_AFTER_FAILURE");
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				outcome,
				moved: created !== a,
				inNew: await writesIn(created, "MARK_AFTER_FAILURE"),
				inA: await writesIn(a, "MARK_AFTER_FAILURE"),
			}).toEqual({ outcome: "ran: true", moved: true, inNew: 1, inA: 0 });
		});
	});

	describe("a branch, a fork at an entry and a /btw branch", () => {
		it.each([
			["branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
			["fork at A's first turn", (session: AgentSession) => session.fork(entryOf(session, A_ROOT))],
			[
				"/btw promotion",
				(session: AgentSession) =>
					session.branchFromBtw(
						BTW_QUESTION,
						{ ...createAssistantMessage(BTW_ANSWER), model: "claude-opus-5-5" },
						session.sessionManager.getLeafId() ?? "",
						session.sessionManager.getSessionId(),
					),
			],
		])("that fails before its commit keeps A's queued follow-up and running job: %s", async (_shape, transition) => {
			using tempDir = TempDir.createSync("@omp-teardown-copy-");
			const { a, session } = await runA(tempDir);
			const job = await runningJob(session, "outgoing job");
			const followUp = { role: "user" as const, content: "MARK_FOLLOW_UP", timestamp: Date.now() };
			session.agent.followUp(followUp);
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
				throw new Error("injected failure before the commit");
			});
			expect({
				outcome: await outcomeOf(transition(session)),
				manager: session.sessionManager.getSessionFile(),
				followUpQueued: session.agent.peekFollowUpQueue().includes(followUp),
				job: { aborted: job.aborted(), status: job.status() },
			}).toEqual({
				outcome: "failed: injected failure before the commit",
				manager: a,
				followUpQueued: true,
				job: { aborted: false, status: "running" },
			});
		});
	});

	describe("the events kept during a transition land in the journal of the session it ends on, once", () => {
		/** Where `text` is: in the journals named, and in the session's live list. */
		async function landed(
			session: AgentSession,
			journals: Record<string, string | undefined>,
			text: string,
		): Promise<Record<string, number | boolean>> {
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const where: Record<string, number> = {};
			for (const [name, file] of Object.entries(journals)) where[name] = await writesIn(file, text);
			return { ...where, live: JSON.stringify(session.state.messages).includes(text) };
		}

		/** An extension whose `event` hook runs `act` once, on the session in `live`. */
		function onceOn(
			live: { session?: AgentSession },
			event: "session_switch" | "session_branch",
			act: (session: AgentSession) => void,
		) {
			let ran = false;
			const extension: ExtensionFactory = pi => {
				const run = async () => {
					if (ran || !live.session) return;
					ran = true;
					act(live.session);
				};
				if (event === "session_switch") pi.on("session_switch", run);
				else pi.on("session_branch", run);
			};
			return extension;
		}

		it("a switch whose publish step throws after an event arrived keeps the event in A and its live list", async () => {
			using tempDir = TempDir.createSync("@omp-teardown-publish-throws-");
			const live: { session?: AgentSession } = {};
			const hook = onceOn(live, "session_switch", session => emitted(session, "MARK_LATE_EVENT"));
			const { a, b, session } = await runA(tempDir, { extensions: [hook] });
			live.session = session;
			spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				throw new Error("injected failure in the publish step");
			});
			expect({
				outcome: await outcomeOf(session.switchSession(b)),
				manager: session.sessionManager.getSessionFile(),
				event: await landed(session, { a, b }, "MARK_LATE_EVENT"),
			}).toEqual({
				outcome: "failed: injected failure in the publish step",
				manager: a,
				event: { a: 1, b: 0, live: true },
			});
		});

		it.each([
			["unchanged", false],
			["changed on disk", true],
		] as const)(
			"a reload of the session's own journal (%s) keeps the event in that journal once and in its live list",
			async (_case, changed) => {
				using tempDir = TempDir.createSync("@omp-teardown-reload-event-");
				const live: { session?: AgentSession } = {};
				const hook = onceOn(live, "session_switch", session => emitted(session, "MARK_RELOAD_EVENT"));
				const { a, session } = await runA(tempDir, { extensions: [hook] });
				live.session = session;
				if (changed) {
					await session.sessionManager.flush();
					const entry = {
						type: "message",
						id: "c0ffee03",
						parentId: session.sessionManager.getLeafId(),
						timestamp: new Date().toISOString(),
						message: { role: "user", content: "MARK_RELOADED_TURN", timestamp: Date.now() },
					};
					await fs.promises.appendFile(a, `${JSON.stringify(entry)}\n`);
				}
				const seq = session.sessionBindingSeq;
				const outcome = await outcomeOf(session.switchSession(a));
				expect({
					outcome,
					manager: session.sessionManager.getSessionFile(),
					event: await landed(session, { a }, "MARK_RELOAD_EVENT"),
					// An unchanged reload publishes no new conversation, the kept event joining the one readers hold.
					seqMoved: session.sessionBindingSeq !== seq,
				}).toEqual({ outcome: "ran: true", manager: a, event: { a: 1, live: true }, seqMoved: changed });
			},
		);

		/** A branch at A's later turn, a fork at A's first turn, a /btw promotion. */
		const copies = [
			["branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
			["fork at A's first turn", (session: AgentSession) => session.fork(entryOf(session, A_ROOT))],
			[
				"/btw promotion",
				(session: AgentSession) =>
					session.branchFromBtw(
						BTW_QUESTION,
						{ ...createAssistantMessage(BTW_ANSWER), model: "claude-opus-5-5" },
						session.sessionManager.getLeafId() ?? "",
						session.sessionManager.getSessionId(),
					),
			],
		] as const;

		it.each(copies)(
			"a %s that fails after an event arrived while the manager held the copy keeps it in A",
			async (_shape, transition) => {
				using tempDir = TempDir.createSync("@omp-teardown-copy-event-fail-");
				const { a, session } = await runA(tempDir);
				let copyFile: string | undefined;
				spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
					copyFile = session.sessionManager.getSessionFile();
					emitted(session, "MARK_COPY_WINDOW_EVENT");
					throw new Error("injected failure before the commit");
				});
				expect({
					outcome: await outcomeOf(transition(session)),
					movedFirst: copyFile !== undefined && copyFile !== a,
					manager: session.sessionManager.getSessionFile(),
					event: await landed(session, { a, copy: copyFile }, "MARK_COPY_WINDOW_EVENT"),
				}).toEqual({
					outcome: "failed: injected failure before the commit",
					movedFirst: true,
					manager: a,
					event: { a: 1, copy: 0, live: true },
				});
			},
		);

		// The copy a rolled-back transition wrote goes through the conditional delete: removed only while it holds the
		// bytes the transition's own writes left there; kept, with what another writer saved into it, and named in the
		// failure otherwise.
		for (const peerSaved of [true, false]) {
			it.each(copies)(
				`a %s that fails before the commit ${peerSaved ? "keeps and names its copy, which another writer saved into" : "deletes its copy, which nobody else wrote"}`,
				async (_shape, transition) => {
					using tempDir = TempDir.createSync("@omp-teardown-copy-rolled-back-");
					const { a, session } = await runA(tempDir);
					let copyFile: string | undefined;
					let managerWrote = false;
					spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
						copyFile = session.sessionManager.getSessionFile();
						if (copyFile !== undefined && copyFile !== a && fs.existsSync(copyFile)) {
							managerWrote = fs.readFileSync(copyFile, "utf8").includes('"type":"session"');
							if (peerSaved) {
								fs.appendFileSync(
									copyFile,
									`${JSON.stringify({ type: "custom", customType: "teardown-peer", data: "MARK_PEER_SAVE" })}\n`,
								);
							}
						}
						throw new Error("injected failure before the commit");
					});
					const outcome = await outcomeOf(transition(session));
					const stored =
						copyFile !== undefined && fs.existsSync(copyFile) ? fs.readFileSync(copyFile, "utf8") : null;
					const facts = { outcome, copyFile, stored: stored === null ? null : stored.length };
					expect(
						{
							movedFirst: copyFile !== undefined && copyFile !== a,
							managerWrote,
							manager: session.sessionManager.getSessionFile(),
							failure: outcome.startsWith("failed: injected failure before the commit"),
							copyLeft: stored !== null,
							keptTheSave: stored?.includes("MARK_PEER_SAVE") === true,
							named: copyFile !== undefined && outcome.includes(copyFile),
						},
						JSON.stringify(facts),
					).toEqual({
						movedFirst: true,
						managerWrote: true,
						manager: a,
						failure: true,
						copyLeft: peerSaved,
						keptTheSave: peerSaved,
						named: peerSaved,
					});
				},
			);
		}

		it.each([
			...copies,
			["path-only branch at A's later turn", (session: AgentSession) => session.branch(entryOf(session, A_LATER))],
		] as const)(
			"a %s that commits writes an event of its window to A once, not to the copy",
			async (shape, transition) => {
				using tempDir = TempDir.createSync("@omp-teardown-copy-event-commit-");
				const live: { session?: AgentSession } = {};
				const hook = onceOn(live, "session_branch", session => emitted(session, "MARK_COPY_WINDOW_EVENT"));
				const skip: ExtensionFactory = pi => {
					pi.on("session_before_branch", async () => ({ skipConversationRestore: true }));
				};
				const extensions = shape.startsWith("path-only") ? [skip, hook] : [hook];
				const { a, session } = await runA(tempDir, { extensions });
				live.session = session;
				expect(await outcomeOf(transition(session))).not.toStartWith("failed");
				const copy = session.sessionManager.getSessionFile();
				expect({
					moved: copy !== a,
					event: await landed(session, { a, copy }, "MARK_COPY_WINDOW_EVENT"),
				}).toEqual({ moved: true, event: { a: 1, copy: 0, live: false } });
			},
		);
	});

	it("a switch held in session_switch while its session is disposed puts nothing back into the disposed session", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-dispose-");
		const live: { session?: AgentSession } = {};
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi => {
			pi.on("session_switch", async () => {
				reached.resolve();
				await held.promise;
			});
		};
		const { b, session } = await runA(tempDir, { extensions: [hook] });
		live.session = session;
		const switching = outcomeOf(session.switchSession(b));
		await reached.promise;
		await session.dispose();
		const atDispose = session.agent.state.messages.length;
		held.resolve();
		const outcome = await switching;
		emitted(session, "MARK_AFTER_DISPOSE");
		expect({
			outcome,
			messages: session.agent.state.messages.length,
			hasB: JSON.stringify(session.agent.state.messages).includes(B_TEXT),
			registry: AgentRegistry.global().get("main")?.session ?? null,
		}).toEqual({
			outcome: "failed: The session was disposed while a session transition ran: the transition goes no further.",
			// The external event after it is the agent's own; nothing of the switch was put back.
			messages: atDispose + 1,
			hasB: false,
			registry: null,
		});
		openSessions.splice(openSessions.indexOf(session), 1);
	});

	it("a switch that fails inside the disposal's own window writes its kept event to the journal it started on", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-dispose-window-");
		const MARK = "MARK_IN_DISPOSAL_WINDOW";
		const live: { session?: AgentSession } = {};
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi => {
			pi.on("session_switch", async () => {
				const session = live.session;
				if (!session) return;
				live.session = undefined;
				emitted(session, MARK);
				reached.resolve();
				await held.promise;
			});
		};
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		live.session = session;
		// A disposal held at its first await: `beginDispose()` has marked the session, and the step that writes the
		// pause's kept events is many awaits away. The rollback below lands in that window, where a release that
		// reads only "has it been released yet" would hand the kept event to the manager, which is on B by now.
		const inDisposal = Promise.withResolvers<void>();
		const releaseDisposal = Promise.withResolvers<void>();
		spyOn(SessionTools.prototype, "applyPendingPrompt").mockImplementationOnce(async () => {
			inDisposal.resolve();
			await releaseDisposal.promise;
		});
		const switching = outcomeOf(session.switchSession(b));
		await reached.promise;
		const disposal = session.dispose();
		await inDisposal.promise;
		held.resolve();
		const outcome = await switching;
		// Read while the disposal still waits: the rollback has run and the disposal has written nothing yet.
		const inWindow = { a: await writesIn(a, MARK), b: await writesIn(b, MARK) };
		releaseDisposal.resolve();
		await disposal;
		expect({
			outcome,
			inWindow,
			after: { a: await writesIn(a, MARK), b: await writesIn(b, MARK) },
		}).toEqual({
			outcome: "failed: The session was disposed while a session transition ran: the transition goes no further.",
			// The transition gave the event to nobody: it is still the pause's to write.
			inWindow: { a: 0, b: 0 },
			// The disposal writes it once, to the journal the transition started on, never to the one it was leaving for.
			after: { a: 1, b: 0 },
		});
		openSessions.splice(openSessions.indexOf(session), 1);
	});

	it("a switch disposed after installing B's messages skips advisor-feed reattachment and switch reconciliation", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-dispose-late-");
		const MARK = "MARK_DISPOSED_LATE";
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const { a, b, session } = await runA(tempDir);
		// Held past `agent.replaceMessages(...)`. A hold in `session_switch` is too early to tell the two paths
		// apart: the rollback would put A back over A. From here an ordinary rollback would reattach the advisor
		// recorder feeds and run the after-switch reconciler, which is what a disposed session must not get.
		spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
			emitted(session, MARK);
			reached.resolve();
			await held.promise;
		});
		const reattached = spyOn(SessionAdvisors.prototype, "reattachRecorderFeeds");
		let reconciled = 0;
		session.setSessionSwitchReconciler(async () => {
			reconciled += 1;
		});
		const switching = outcomeOf(session.switchSession(b));
		await reached.promise;
		const movedOff = session.sessionManager.getSessionFile() !== a;
		const hadB = JSON.stringify(session.agent.state.messages).includes(B_TEXT);
		await session.dispose();
		held.resolve();
		const outcome = await switching;
		expect({
			outcome,
			movedOff,
			hadB,
			// The hold's own disposal returns the manager to A; the rollback's restoring steps are the difference.
			manager: session.sessionManager.getSessionFile(),
			restored: { advisorFeeds: reattached.mock.calls.length, switchReconciler: reconciled },
			event: { a: await writesIn(a, MARK), b: await writesIn(b, MARK) },
		}).toEqual({
			outcome: "failed: The session was disposed while a session transition ran: the transition goes no further.",
			// The hold is past both the manager's move and B's messages entering the agent.
			movedOff: true,
			hadB: true,
			manager: a,
			// Nothing is put back into a disposed session.
			restored: { advisorFeeds: 0, switchReconciler: 0 },
			event: { a: 1, b: 0 },
		});
		openSessions.splice(openSessions.indexOf(session), 1);
	});

	it("a switch whose target history read fails rolls back to A whole", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-history-read-");
		const { a, b, session } = await runA(tempDir);
		const state = await outgoingState(session);
		spyOn(session.sessionManager, "admitHistory").mockImplementationOnce(async () => {
			throw new Error("injected history read failure");
		});
		expect({
			outcome: await outcomeOf(session.switchSession(b)),
			manager: session.sessionManager.getSessionFile(),
			live: JSON.stringify(session.state.messages).includes("MARK_A_LATER"),
			state: state(),
		}).toEqual({
			outcome: "failed: injected history read failure",
			manager: a,
			live: true,
			state: { ...KEPT, decisions: ["rolledBack"] },
		});
	});

	describe("a disposal during a transition writes what the transition kept to the journal it started on", () => {
		const MARK = "MARK_KEPT_AT_DISPOSAL";

		it.each([
			["switch held in its session_switch hook", "session_switch"],
			["switch held in its before-switch reconciler", "reconciler"],
			["branch held in its session_branch hook", "session_branch"],
		] as const)("a %s: the event is in A once, nowhere else, and the agent stays empty", async (_shape, where) => {
			using tempDir = TempDir.createSync("@omp-teardown-dispose-kept-");
			const live: { session?: AgentSession } = {};
			const held = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<string | undefined>();
			/** Once: the agent emits an event, then the transition waits here while the session is disposed. */
			const hold = async () => {
				const session = live.session;
				if (!session) return;
				live.session = undefined;
				emitted(session, MARK);
				reached.resolve(session.sessionManager.getSessionFile());
				await held.promise;
			};
			const hook: ExtensionFactory = pi => {
				if (where === "session_switch") pi.on("session_switch", hold);
				if (where === "session_branch") pi.on("session_branch", hold);
			};
			const { a, b, session } = await runA(tempDir, { extensions: [hook] });
			if (where === "reconciler") session.setSessionBeforeSwitchReconciler(hold);
			live.session = session;
			const transition = outcomeOf(
				where === "session_branch" ? session.branch(entryOf(session, A_LATER)) : session.switchSession(b),
			);
			const heldOn = await reached.promise;
			let agentAfterDispose: number;
			let atDispose: { a: number; elsewhere: number };
			try {
				await session.dispose();
				agentAfterDispose = session.agent.state.messages.length;
				// Written before dispose returned, while the transition still waits in its hook.
				atDispose = { a: await writesIn(a, MARK), elsewhere: await writesIn(heldOn === a ? b : heldOn, MARK) };
			} finally {
				held.resolve();
			}
			const outcome = await transition;
			expect({
				refused: outcome.startsWith("failed:"),
				heldOnA: heldOn === a,
				agentAfterDispose,
				atDispose,
				after: { a: await writesIn(a, MARK), b: await writesIn(b, MARK), heldOn: await writesIn(heldOn, MARK) },
				agentAfter: session.agent.state.messages.length,
			}).toEqual({
				refused: true,
				// The reconciler runs before the manager moves: the session's own manager writes the event there.
				heldOnA: where === "reconciler",
				agentAfterDispose: 0,
				atDispose: { a: 1, elsewhere: 0 },
				after: { a: 1, b: 0, heldOn: where === "reconciler" ? 1 : 0 },
				agentAfter: 0,
			});
			openSessions.splice(openSessions.indexOf(session), 1);
		});

		it.each([
			["no older request capture is pending", false],
			["an older reply's request capture is pending", true],
		] as const)(
			"a reload whose commit callback disposes the session completes when %s",
			async (_case, holdCapture) => {
				using tempDir = TempDir.createSync("@omp-teardown-reload-dispose-");
				const { a, session } = await runA(tempDir);
				const model = session.model;
				if (!model) throw new Error("Expected the session's model");
				const captureEntered = Promise.withResolvers<void>();
				const captureGo = Promise.withResolvers<ProviderRequestCapture>();
				if (holdCapture) {
					// An older reply whose journal write waits for its request capture: the reload's kept event is written
					// behind it, and the capture's write waits for the reload's generation.
					class HeldCapture extends ProviderRequestCaptureTurn {
						override finish(): Promise<ProviderRequestCapture> {
							captureEntered.resolve();
							return captureGo.promise;
						}
					}
					const older = {
						...createAssistantMessage("an older reply with a pending capture"),
						api: model.api,
						provider: model.provider,
						model: model.id,
					};
					pendingRequestCaptures.set(older, new HeldCapture(session.sessionManager, ""));
					session.agent.emitExternalEvent({ type: "message_end", message: older });
					await captureEntered.promise;
				}
				session.setSessionBeforeSwitchReconciler(async () => {});
				session.setSessionSwitchReconciler(async () => {
					emitted(session, MARK);
					captureGo.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" });
				});
				let disposal: Promise<string> | undefined;
				let insideCallback: string | undefined;
				session.setSessionCommitReconciler(async outcome => {
					if (outcome !== "committed") return;
					disposal = outcomeOf(session.dispose({ drainTimeoutMs: 25 }));
					const bound = Promise.withResolvers<string>();
					const timer = setTimeout(() => bound.resolve("timed out inside the commit callback"), 3_000);
					try {
						insideCallback = await Promise.race([disposal, bound.promise]);
					} finally {
						clearTimeout(timer);
					}
				});
				try {
					const reload = await outcomeOf(session.switchSession(a));
					expect({
						reload,
						insideCallback,
						disposal: await disposal,
						copies: await writesIn(a, MARK),
					}).toEqual({
						reload: "ran: true",
						insideCallback: "ran: undefined",
						disposal: "ran: undefined",
						copies: 1,
					});
				} finally {
					captureGo.resolve({ status: "UNCAPTURED", reason: "test cleanup" });
					openSessions.splice(openSessions.indexOf(session), 1);
				}
			},
		);

		it.each([
			["rolls back", false],
			["is disposed", true],
		] as const)(
			"a tool result its abort journaled stays journaled once when a switch held in its before-switch reconciler %s",
			async (_case, dispose) => {
				using tempDir = TempDir.createSync("@omp-teardown-dispose-dedupe-");
				const { a, b, session } = await runA(tempDir);
				const model = session.model;
				if (!model) throw new Error("Expected the session's model");
				const callId = "call_kept_abort_result";
				const assistant = createAssistantMessage("a tool call just before the switch");
				assistant.api = model.api;
				assistant.provider = model.provider;
				assistant.model = model.id;
				assistant.content.push({ type: "toolCall", id: callId, name: "read", arguments: { path: "fixture" } });
				assistant.stopReason = "toolUse";
				session.agent.emitExternalEvent({ type: "message_end", message: assistant });
				await session.settleInFlightMessagePersistence();
				await session.sessionManager.flush();
				const marker = "MARK_KEPT_ABORT_RESULT";
				// The switch's abort journals the call's result, and the agent emits it too: the pause keeps that event.
				const abort = session.agent.abort.bind(session.agent);
				spyOn(session.agent, "abort").mockImplementationOnce(reason => {
					abort(reason);
					session.agent.emitExternalEvent({
						type: "message_end",
						message: {
							role: "toolResult",
							toolCallId: callId,
							toolName: "read",
							content: [{ type: "text", text: marker }],
							isError: true,
							timestamp: Date.now(),
						},
					});
				});
				const entered = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				session.setSessionBeforeSwitchReconciler(async () => {
					entered.resolve();
					await proceed.promise;
					throw new Error("injected before-switch failure");
				});
				const transition = outcomeOf(session.switchSession(b));
				await entered.promise;
				let before: number;
				try {
					await session.sessionManager.flush();
					before = await writesIn(a, marker);
					if (dispose) {
						await session.dispose();
						openSessions.splice(openSessions.indexOf(session), 1);
					}
				} finally {
					proceed.resolve();
				}
				const outcome = await transition;
				if (!dispose) await session.sessionManager.flush();
				expect({
					before,
					after: await writesIn(a, marker),
					target: await writesIn(b, marker),
					refused: outcome.startsWith("failed:"),
				}).toEqual({ before: 1, after: 1, target: 0, refused: true });
			},
		);

		it.each([
			["lands", false],
			["is refused", true],
		] as const)(
			"dispose waits for the write to A, finishes its teardown and reports it when it %s",
			async (_case, refuse) => {
				using tempDir = TempDir.createSync("@omp-teardown-dispose-write-");
				const entered = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				const writerEntered = Promise.withResolvers<void>();
				const writerGo = Promise.withResolvers<void>();
				const live: { session?: AgentSession } = {};
				const hook: ExtensionFactory = pi => {
					pi.on("session_switch", async () => {
						const session = live.session;
						if (!session) return;
						live.session = undefined;
						emitted(session, MARK);
						entered.resolve();
						await proceed.promise;
					});
				};
				const { a, b, session } = await runA(tempDir, { extensions: [hook] });
				live.session = session;
				const open = SessionManager.open.bind(SessionManager);
				spyOn(SessionManager, "open").mockImplementation(
					async (...args: Parameters<typeof SessionManager.open>) => {
						if (args[0] === a) {
							writerEntered.resolve();
							await writerGo.promise;
							if (refuse) throw new Error("injected: the old journal does not open");
						}
						return await open(...args);
					},
				);
				const managerClose = spyOn(session.sessionManager, "close");
				const transition = outcomeOf(session.switchSession(b));
				await entered.promise;
				const disposing = outcomeOf(session.dispose());
				let whileHeld: string;
				let disposal: string;
				let atDispose: { a: number; b: number; agent: number; managerClosed: boolean };
				try {
					await writerEntered.promise;
					const later = Promise.withResolvers<string>();
					const timer = setTimeout(() => later.resolve("pending"), 200);
					try {
						whileHeld = await Promise.race([disposing, later.promise]);
					} finally {
						clearTimeout(timer);
					}
					writerGo.resolve();
					disposal = await disposing;
					atDispose = {
						a: await writesIn(a, MARK),
						b: await writesIn(b, MARK),
						agent: session.agent.state.messages.length,
						// The teardown went on past the refused write: the session's writer closed.
						managerClosed: managerClose.mock.calls.length > 0,
					};
				} finally {
					writerGo.resolve();
					proceed.resolve();
					openSessions.splice(openSessions.indexOf(session), 1);
				}
				expect({ whileHeld, disposal, atDispose, transition: await transition }).toEqual({
					whileHeld: "pending",
					disposal: refuse ? "failed: injected: the old journal does not open" : "ran: undefined",
					atDispose: { a: refuse ? 0 : 1, b: 0, agent: 0, managerClosed: true },
					// The disposal reports the refused write; the switch ends with its own error.
					transition:
						"failed: The session was disposed while a session transition ran: the transition goes no further.",
				});
			},
		);
	});

	it.each([
		["/new that fails in its memory reset", "/new"],
		["branch that fails clearing the advisor spend", "branch"],
	] as const)(
		"a %s after its commit resolves as committed, reports the failure, and gives up its session only once the outgoing journal has the kept event",
		async (_shape, transition) => {
			using tempDir = TempDir.createSync("@omp-teardown-postcommit-write-");
			const MARK = "MARK_KEPT_PAST_COMMIT";
			const live: { session?: AgentSession } = {};
			const hook: ExtensionFactory = pi => {
				pi.on("session_branch", async () => {
					const session = live.session;
					if (!session) return;
					live.session = undefined;
					emitted(session, MARK);
				});
			};
			const { a, session, sessionManager } = await runA(tempDir, { extensions: [hook] });
			if (transition === "/new") {
				// The event arrives once the manager holds the new journal, before the publish: A's, written there after.
				const newSession = sessionManager.newSession.bind(sessionManager);
				spyOn(sessionManager, "newSession").mockImplementationOnce(async (...args) => {
					const result = await newSession(...args);
					emitted(session, MARK);
					return result;
				});
			} else {
				live.session = session;
			}
			// The write to A, through a manager of its own, waits until the test lets it go.
			const writerEntered = Promise.withResolvers<void>();
			const writerGo = Promise.withResolvers<void>();
			const open = SessionManager.open.bind(SessionManager);
			spyOn(SessionManager, "open").mockImplementation(async (...args: Parameters<typeof SessionManager.open>) => {
				if (args[0] !== a) return await open(...args);
				writerEntered.resolve();
				await writerGo.promise;
				return await open(...args);
			});
			if (transition === "/new") {
				spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
					throw new Error("injected failure after the commit");
				});
			} else {
				spyOn(SessionAdvisors.prototype, "clearCost").mockImplementationOnce(() => {
					throw new Error("injected failure after the commit");
				});
			}
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice") notices.push(`${event.level}: ${event.message}`);
			});
			const operation = outcomeOf(
				transition === "/new" ? session.newSession() : session.branch(entryOf(session, A_LATER)),
			);
			let whileWriterHeld: string;
			try {
				await writerEntered.promise;
				const later = Promise.withResolvers<string>();
				const timer = setTimeout(() => later.resolve("pending"), 200);
				try {
					whileWriterHeld = await Promise.race([operation, later.promise]);
				} finally {
					clearTimeout(timer);
				}
			} finally {
				writerGo.resolve();
			}
			const outcome = await operation;
			// Settled: the write landed before the transition gave up its session.
			const atSettle = await writesIn(a, MARK);
			const current = session.sessionManager.getSessionFile();
			const moved =
				transition === "/new"
					? `Started new session ${session.sessionManager.getSessionId()}`
					: `Branched into session ${session.sessionManager.getSessionId()}`;
			const what = transition === "/new" ? "new session" : "branch";
			// The step that failed came after the commit: the transition resolves with the session moved, and the
			// failure is reported beside it. A rejection here would tell the caller the session stayed on A.
			expect({
				whileWriterHeld,
				committed: outcome.startsWith("ran: "),
				moved: current !== a,
				notices,
				atSettle,
				current: await writesIn(current, MARK),
			}).toEqual({
				whileWriterHeld: "pending",
				committed: true,
				moved: true,
				notices: [`error: ${moved}, but finishing the ${what} failed: injected failure after the commit`],
				atSettle: 1,
				current: 0,
			});
		},
	);

	it("a switch that commits while the transcript it left refuses the kept event's write reports one persistence error naming it", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-commit-write-refused-");
		const MARK = "MARK_KEPT_WRITE_REFUSED";
		const live: { session?: AgentSession } = {};
		const hook: ExtensionFactory = pi => {
			pi.on("session_switch", async () => {
				const session = live.session;
				if (!session) return;
				live.session = undefined;
				emitted(session, MARK);
			});
		};
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		live.session = session;
		const reported: string[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error =>
			reported.push(`${error instanceof LeftTranscriptWriteError}: ${error.message}`),
		);
		const open = SessionManager.open.bind(SessionManager);
		spyOn(SessionManager, "open").mockImplementation(async (...args: Parameters<typeof SessionManager.open>) => {
			if (args[0] === a) throw new Error("injected: the left transcript does not open");
			return await open(...args);
		});
		try {
			const outcome = await outcomeOf(session.switchSession(b));
			await session.sessionManager.flush();
			expect({
				outcome,
				manager: session.sessionManager.getSessionFile(),
				reported,
				// Reported, not latched: the journal the session now writes has no failure of its own.
				latched: session.sessionManager.getPersistenceFailure()?.message,
				a: await writesIn(a, MARK),
				b: await writesIn(b, MARK),
			}).toEqual({
				outcome: "ran: true",
				manager: b,
				reported: [
					`true: 1 event(s) emitted while a session transition ran were not written to ${a}, the transcript the session left: injected: the left transcript does not open`,
				],
				latched: undefined,
				a: 0,
				b: 0,
			});
		} finally {
			unsubscribe();
		}
	});

	it("a switch whose left transcript opens but refuses the write logs one error and counts only the events it lacks", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-commit-write-eacces-");
		const DURABLE = "MARK_ALREADY_IN_A";
		const LOST = "MARK_NOT_WRITTEN";
		const live: { session?: AgentSession; a?: string; durable?: AgentMessage } = {};
		const hook: ExtensionFactory = pi => {
			pi.on("session_switch", async () => {
				const { session, a, durable } = live;
				if (!session || !a || !durable) return;
				live.session = undefined;
				// A's writes are refused from here; the session's manager is on B.
				fs.chmodSync(a, 0o444);
				// An event A already holds, and one it lacks.
				session.agent.emitExternalEvent({ type: "message_end", message: durable });
				emitted(session, LOST);
			});
		};
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		const durable = {
			...createAssistantMessage(DURABLE),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		session.agent.emitExternalEvent({ type: "message_end", message: durable });
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect(await writesIn(a, DURABLE)).toBe(1);
		Object.assign(live, { session, a, durable });
		const reported: string[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error =>
			reported.push(`${error instanceof LeftTranscriptWriteError}: ${error.message}`),
		);
		const errors = spyOn(logger, "error");
		// The print and RPC surface: what it tells the user of this kind.
		const frames: string[] = [];
		spyOn(process.stderr, "write").mockImplementation(() => true);
		const stopRpc = registerRpcPersistenceSurface(session, frame =>
			frames.push(String(Reflect.get(frame, "message"))),
		);
		try {
			const outcome = await outcomeOf(session.switchSession(b));
			await session.sessionManager.flush();
			const diagnostics = errors.mock.calls.filter(([message]) => String(message).startsWith("Session persistence"));
			expect({
				outcome,
				reported: reported.map(line => line.replace(/: EACCES.*$/, ": EACCES")),
				diagnostics: diagnostics.length,
				told: frames.map(frame => frame.replace(/\(EACCES.*\)/, "(EACCES)")),
				a: { durable: await writesIn(a, DURABLE), lost: await writesIn(a, LOST) },
				b: await writesIn(b, LOST),
			}).toEqual({
				outcome: "ran: true",
				reported: [
					`true: 1 event(s) emitted while a session transition ran were not written to ${a}, the transcript the session left: EACCES`,
				],
				diagnostics: 1,
				told: [
					`Session transcript ${shortenPath(a)} lacks 1 event(s) a session transition could not write there (EACCES). Nothing retries them; the current session keeps saving.`,
				],
				a: { durable: 1, lost: 0 },
				b: 0,
			});
		} finally {
			stopRpc();
			unsubscribe();
			fs.chmodSync(a, 0o644);
		}
	});

	it.each([
		["no transition runs", "none"],
		["a reload of its own journal commits", "reload"],
	] as const)(
		"a reply whose request capture is still pending when %s is journaled where it belongs, once",
		async (_case, transition) => {
			using tempDir = TempDir.createSync("@omp-teardown-reload-pending-capture-");
			const REPLY = "MARK_REPLY_WITH_PENDING_CAPTURE";
			const { a, b, session } = await runA(tempDir);
			const model = session.model;
			if (!model) throw new Error("Expected the session's model");
			const captureEntered = Promise.withResolvers<void>();
			const captureGo = Promise.withResolvers<ProviderRequestCapture>();
			// The reply's journal write waits for its request capture, which ends only after the transition.
			class HeldCapture extends ProviderRequestCaptureTurn {
				override finish(): Promise<ProviderRequestCapture> {
					captureEntered.resolve();
					return captureGo.promise;
				}
			}
			const reply = { ...createAssistantMessage(REPLY), api: model.api, provider: model.provider, model: model.id };
			pendingRequestCaptures.set(reply, new HeldCapture(session.sessionManager, ""));
			session.agent.emitExternalEvent({ type: "message_end", message: reply });
			await captureEntered.promise;
			let outcome = "none";
			try {
				if (transition === "reload") outcome = await outcomeOf(session.switchSession(a));
			} finally {
				captureGo.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" });
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				outcome,
				a: await writesIn(a, REPLY),
				b: await writesIn(b, REPLY),
				live: JSON.stringify(session.state.messages).includes(REPLY),
			}).toEqual({
				outcome: transition === "none" ? "none" : "ran: true",
				// A reload stays on A: the reply written after it lands there, and the session keeps it.
				a: 1,
				b: 0,
				live: true,
			});
		},
	);

	it.each([
		["rolls back when its journal fails to open", "failed"],
		["commits", "committed"],
	] as const)(
		"a completed message queued for the outgoing journal behind a pending capture reaches it when a /new %s",
		async (_case, decision) => {
			using tempDir = TempDir.createSync("@omp-teardown-queued-write-");
			const QUEUED = "MARK_QUEUED_BEHIND_THE_CAPTURE";
			const { a, session, sessionManager } = await runA(tempDir);
			const model = session.model;
			if (!model) throw new Error("Expected the session's model");
			const captureEntered = Promise.withResolvers<void>();
			const captureGo = Promise.withResolvers<ProviderRequestCapture>();
			// An older reply whose journal write waits for its request capture: the write queued behind it waits too.
			class HeldCapture extends ProviderRequestCaptureTurn {
				override finish(): Promise<ProviderRequestCapture> {
					captureEntered.resolve();
					return captureGo.promise;
				}
			}
			const older = {
				...createAssistantMessage("an older reply whose request capture is pending"),
				api: model.api,
				provider: model.provider,
				model: model.id,
			};
			pendingRequestCaptures.set(older, new HeldCapture(session.sessionManager, ""));
			session.agent.emitExternalEvent({ type: "message_end", message: older });
			await captureEntered.promise;
			// The message the session completes inside the transition, before its drain: the pause keeps it, and the
			// drain queues it as a write for the journal the session is on, behind the held capture.
			const drainRecorders = SessionAdvisors.prototype.drainAndDetachRecorders;
			spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(
				async function (this: SessionAdvisors) {
					emitted(session, QUEUED);
					return drainRecorders.call(this);
				},
			);
			const staged = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			// The manager takes the new journal's id; the transition holds it until this returns.
			const newSession = sessionManager.newSession.bind(sessionManager);
			spyOn(sessionManager, "newSession").mockImplementationOnce(async options => {
				await newSession(options);
				staged.resolve();
				await proceed.promise;
				if (decision === "failed") throw new Error("injected: the new journal cannot be opened");
			});
			const run = outcomeOf(session.newSession());
			await staged.promise;
			// The capture ends while /new holds its target: the write behind it runs with the manager already on
			// the new journal, and no decision made about which journal owns it.
			captureGo.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" });
			try {
				await session.settleInFlightMessagePersistence();
			} finally {
				proceed.resolve();
			}
			const outcome = await run;
			await session.settleInFlightMessagePersistence();
			const now = session.sessionManager.getSessionFile();
			const movedOff = now !== undefined && path.resolve(now) !== path.resolve(a);
			await session.sessionManager.flush();
			expect({
				refused: outcome.startsWith("failed:"),
				movedOff,
				a: await writesIn(a, QUEUED),
				now: movedOff ? await writesIn(now, QUEUED) : 0,
			}).toEqual({
				refused: decision === "failed",
				movedOff: decision === "committed",
				// The journal the write was queued for takes it: the one a failed /new rolled back to, and the one a
				// committed /new left.
				a: 1,
				now: 0,
			});
		},
	);

	const DRAINED = "MARK_PAUSED_DRAINED";
	const LATER = "MARK_PAUSED_LATER";

	async function withNewSessionHeldAfterDrain(
		session: AgentSession,
		check: (stagedFile: string, releaseCapture: () => Promise<void>) => Promise<void>,
	): Promise<string> {
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		const captureEntered = Promise.withResolvers<void>();
		const captureGo = Promise.withResolvers<ProviderRequestCapture>();
		class HeldCapture extends ProviderRequestCaptureTurn {
			override finish(): Promise<ProviderRequestCapture> {
				captureEntered.resolve();
				return captureGo.promise;
			}
		}
		const older = {
			...createAssistantMessage("an older reply whose request capture is pending"),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		pendingRequestCaptures.set(older, new HeldCapture(session.sessionManager, ""));
		session.agent.emitExternalEvent({ type: "message_end", message: older });
		await captureEntered.promise;
		const releaseCapture = async () => {
			captureGo.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" });
			await session.settleInFlightMessagePersistence();
		};

		const drainRecorders = SessionAdvisors.prototype.drainAndDetachRecorders;
		spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(
			async function (this: SessionAdvisors) {
				emitted(session, DRAINED);
				return drainRecorders.call(this);
			},
		);
		const staged = Promise.withResolvers<string>();
		const proceed = Promise.withResolvers<void>();
		const outgoing = session.sessionManager.getSessionFile();
		// The caller does not pass its manager. The session's manager is the same object, so the cast reaches its writers.
		const manager = session.sessionManager as SessionManager;
		const newSession = manager.newSession.bind(manager);
		spyOn(manager, "newSession").mockImplementationOnce(async options => {
			await newSession(options);
			const stagedFile = session.sessionManager.getSessionFile();
			if (!stagedFile || stagedFile === outgoing) throw new Error("Expected the replacement journal to be staged");
			staged.resolve(stagedFile);
			await proceed.promise;
		});
		const run = outcomeOf(session.newSession());
		try {
			const stagedFile = await Promise.race([
				staged.promise,
				run.then(() => {
					throw new Error("Expected /new to wait with the replacement journal staged");
				}),
			]);
			await check(stagedFile, releaseCapture);
		} finally {
			captureGo.resolve({ status: "UNCAPTURED", reason: "test cleanup" });
			proceed.resolve();
			await run;
		}
		return run;
	}

	it.each(["before disposal", "after disposal"] as const)(
		"disposal saves the drained event when the older capture settles %s",
		async when => {
			using tempDir = TempDir.createSync("@omp-teardown-dispose-drained-event-");
			const { a, session } = await runA(tempDir);
			const outcome = await withNewSessionHeldAfterDrain(session, async (stagedFile, releaseCapture) => {
				emitted(session, LATER);
				if (when === "before disposal") await releaseCapture();
				await session.dispose({ drainTimeoutMs: 50 });
				openSessions.splice(openSessions.indexOf(session), 1);
				const drainedAtDispose = await writesIn(a, DRAINED);
				await releaseCapture();
				expect({
					drainedAtDispose,
					outgoing: [await writesIn(a, DRAINED), await writesIn(a, LATER)],
					staged: [await writesIn(stagedFile, DRAINED), await writesIn(stagedFile, LATER)],
				}).toEqual({ drainedAtDispose: 1, outgoing: [1, 1], staged: [0, 0] });
			});
			expect(outcome).toMatch(/^failed: The session was disposed/);
		},
	);

	it.each(["before the later event", "after the later event"] as const)(
		"/new journals kept events in emission order when the older capture settles %s",
		async when => {
			using tempDir = TempDir.createSync("@omp-teardown-drained-event-order-");
			const { a, session } = await runA(tempDir);
			const outcome = await withNewSessionHeldAfterDrain(session, async (_stagedFile, releaseCapture) => {
				if (when === "before the later event") await releaseCapture();
				emitted(session, LATER);
				if (when === "after the later event") await releaseCapture();
			});
			expect(outcome).toBe("ran: true");
			const journal = await Bun.file(a).text();
			expect(journal.match(/MARK_PAUSED_(?:DRAINED|LATER)/g)).toEqual([DRAINED, LATER]);
			const current = session.sessionManager.getSessionFile();
			expect([await writesIn(current, DRAINED), await writesIn(current, LATER)]).toEqual([0, 0]);
		},
	);

	it("a completed message queued behind a pending capture reaches the sibling journal the store moved to", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-queued-write-move-off-");
		const QUEUED = "MARK_QUEUED_ACROSS_THE_STORE_MOVE";
		const { a, session } = await runA(tempDir);
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		const captureEntered = Promise.withResolvers<void>();
		const captureGo = Promise.withResolvers<ProviderRequestCapture>();
		class HeldCapture extends ProviderRequestCaptureTurn {
			override finish(): Promise<ProviderRequestCapture> {
				captureEntered.resolve();
				return captureGo.promise;
			}
		}
		const older = {
			...createAssistantMessage("an older reply whose request capture is pending"),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		pendingRequestCaptures.set(older, new HeldCapture(session.sessionManager, ""));
		session.agent.emitExternalEvent({ type: "message_end", message: older });
		await captureEntered.promise;
		// Queued behind that capture, for this conversation.
		emitted(session, QUEUED);
		// Another writer replaces the journal: the next entry moves this same conversation to a sibling of it,
		// under a new session id, with no transition of its own.
		await Bun.write(
			a,
			`${JSON.stringify({ type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: tempDir.path() })}\n`,
		);
		session.sessionManager.appendMessage({
			role: "user",
			content: "claims the replaced journal",
			timestamp: Date.now(),
		});
		await session.sessionManager.flush();
		const sibling = session.sessionManager.getSessionFile();
		captureGo.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" });
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect({
			moved: sibling !== undefined && path.resolve(sibling) !== path.resolve(a),
			sibling: sibling === undefined ? 0 : await writesIn(sibling, QUEUED),
			live: JSON.stringify(session.state.messages).includes(QUEUED),
		}).toEqual({
			// The conversation did not change: the journal it moved to takes the write the session still shows.
			moved: true,
			sibling: 1,
			live: true,
		});
	});

	/** What runs while the reply's capture is pending; whether the session ends on A; whether its list keeps the reply. */
	const pendingCaptureCases = [
		["no transition runs", "none", true, false],
		["a reload of its own journal commits", "reload", true, false],
		["a switch to B rolls back", "switch rolled back", true, false],
		["a branch rolls back after the capture ends while it holds the copy", "branch rolled back", true, false],
		["a switch to B commits", "switch", false, false],
		["/new commits", "/new", false, false],
		["/delete commits", "/delete", false, false],
		["a branch at A's later turn commits", "branch", false, false],
		["a fork at A's first turn commits", "fork", false, false],
		["a whole-session fork commits", "whole fork", false, true],
	] as const;

	/** A reply whose journal write waits for its request capture, with one tool call; `release` ends the capture. */
	function pendingReply(session: AgentSession, text: string, callId: string) {
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		const entered = Promise.withResolvers<void>();
		const go = Promise.withResolvers<ProviderRequestCapture>();
		class HeldCapture extends ProviderRequestCaptureTurn {
			override finish(): Promise<ProviderRequestCapture> {
				entered.resolve();
				return go.promise;
			}
		}
		const reply = { ...createAssistantMessage(text), api: model.api, provider: model.provider, model: model.id };
		reply.content.push({ type: "toolCall", id: callId, name: "read", arguments: { path: "fixture" } });
		reply.stopReason = "toolUse";
		pendingRequestCaptures.set(reply, new HeldCapture(session.sessionManager, ""));
		return {
			reply,
			entered: entered.promise,
			release: () => go.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" }),
		};
	}

	/** The agent's result of the call `callId`, saying `text`, as an event. */
	function resultOf(session: AgentSession, callId: string, text: string) {
		session.agent.emitExternalEvent({
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName: "read",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: Date.now(),
			},
		});
	}

	it.each(pendingCaptureCases)(
		"a reply whose request capture is still pending when %s lands in the journal of its run once, with its tool result",
		async (_case, transition, staysOnA, carried) => {
			using tempDir = TempDir.createSync("@omp-teardown-pending-capture-");
			const REPLY = "MARK_REPLY_WITH_PENDING_CAPTURE";
			const RESULT = "MARK_RESULT_OF_THE_PENDING_REPLY";
			const { a, b, session } = await runA(tempDir);
			const callId = "call_of_the_pending_reply";
			const pending = pendingReply(session, REPLY, callId);
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			resultOf(session, callId, RESULT);
			await pending.entered;
			const reported: string[] = [];
			const unsubscribe = session.sessionManager.onPersistenceError(error => reported.push(error.message));
			if (transition === "switch rolled back") {
				spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
					throw new Error("injected failure in the publish step");
				});
			}
			if (transition === "branch rolled back") {
				// The capture ends while the manager holds the copy, before the branch decides: the reply is parked
				// for the decision, and the rollback keeps it in A through the session's own manager.
				spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
					pending.release();
					await session.settleInFlightMessagePersistence();
					throw new Error("injected failure before the commit");
				});
			}
			let outcome = "none";
			try {
				if (transition === "reload") outcome = await outcomeOf(session.switchSession(a));
				if (transition === "switch" || transition === "switch rolled back") {
					outcome = await outcomeOf(session.switchSession(b));
				}
				if (transition === "/new") outcome = await outcomeOf(session.newSession());
				if (transition === "/delete") outcome = await outcomeOf(session.newSession({ drop: true }));
				if (transition === "branch" || transition === "branch rolled back") {
					outcome = await outcomeOf(session.branch(entryOf(session, A_LATER)));
				}
				if (transition === "fork") outcome = await outcomeOf(session.fork(entryOf(session, A_ROOT)));
				if (transition === "whole fork") outcome = await outcomeOf(session.fork());
			} finally {
				pending.release();
			}
			try {
				await session.settleInFlightMessagePersistence();
				await session.sessionManager.flush();
				const current = session.sessionManager.getSessionFile();
				expect({
					outcome: outcome.startsWith("failed:") ? "failed" : outcome === "none" ? "none" : "ran",
					onA: current === a,
					a: { reply: await writesIn(a, REPLY), result: await writesIn(a, RESULT) },
					// Read back from disk: what reopening the session's journal finds.
					current:
						current === a
							? "A"
							: { reply: await writesIn(current, REPLY), result: await writesIn(current, RESULT) },
					// On A, the session's own manager wrote them: a later write of its own keeps them.
					inManager:
						current === a &&
						session.sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(REPLY)).length,
					b: await writesIn(b, REPLY),
					live: JSON.stringify(session.state.messages).includes(REPLY),
					reported,
				}).toEqual({
					outcome: transition === "none" ? "none" : transition.endsWith("rolled back") ? "failed" : "ran",
					onA: staysOnA,
					// /delete dropped A: nothing to write to, and nothing reported.
					a: transition === "/delete" ? { reply: 0, result: 0 } : { reply: 1, result: 1 },
					// A whole-session fork goes on in the copy with the reply in its list: its journal takes it too.
					current: staysOnA ? "A" : carried ? { reply: 1, result: 1 } : { reply: 0, result: 0 },
					inManager: staysOnA ? 1 : false,
					b: 0,
					// The session a switch, /new or a branch moved to does not take the reply into its list.
					live: staysOnA || carried,
					reported: [],
				});
			} finally {
				unsubscribe();
			}
		},
	);

	it.each([
		["arrives once the session is on B", "late"],
		["arrives while the next switch, to C, runs", "late during the next switch"],
		["shares its call id with B's newer reply (F8)", "reused call id"],
		["shares its call id after B's next run started", "next run"],
		["reuses the id after A's result has already been written", "answered"],
	] as const)(
		"a result of a reply left in A goes to the journal of the reply it answers when it %s",
		async (_case, scenario) => {
			using tempDir = TempDir.createSync("@omp-teardown-left-reply-result-");
			const REPLY = "MARK_LEFT_REPLY";
			const RESULT = "MARK_RESULT_BY_CALL_ID";
			const { a, b, session } = await runA(tempDir);
			const callId = "ollama:0:read";
			const pending = pendingReply(session, REPLY, callId);
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			await pending.entered;
			try {
				expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			expect(await writesIn(a, REPLY)).toBe(1);
			const c = await writeJournal(tempDir.join("c"), tempDir.path(), ["third journal"]);
			if (scenario === "late") resultOf(session, callId, RESULT);
			if (scenario === "late during the next switch") {
				session.setSessionSwitchReconciler(async () => resultOf(session, callId, RESULT));
				expect(await outcomeOf(session.switchSession(c))).toBe("ran: true");
			}
			if (scenario === "reused call id") {
				// A provider that names calls by position (Ollama) gives B's reply the same id.
				const model = session.model;
				if (!model) throw new Error("Expected the session's model");
				const fresh = {
					...createAssistantMessage("MARK_B_REPLY"),
					api: model.api,
					provider: model.provider,
					model: model.id,
				};
				fresh.content.push({ type: "toolCall", id: callId, name: "read", arguments: { path: "other" } });
				fresh.stopReason = "toolUse";
				session.agent.emitExternalEvent({ type: "message_end", message: fresh });
				resultOf(session, callId, RESULT);
			}
			if (scenario === "next run") {
				session.agent.emitExternalEvent({ type: "agent_start" });
				resultOf(session, callId, RESULT);
			}
			if (scenario === "answered") {
				resultOf(session, callId, "MARK_ANSWER_ALREADY_WRITTEN_TO_A");
				await session.settleInFlightMessagePersistence();
				expect(await writesIn(a, "MARK_ANSWER_ALREADY_WRITTEN_TO_A")).toBe(1);
				resultOf(session, callId, RESULT);
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const ownResult = scenario === "late" || scenario === "late during the next switch";
			expect({
				a: await writesIn(a, RESULT),
				b: await writesIn(b, RESULT),
				c: await writesIn(c, RESULT),
				live: JSON.stringify(session.state.messages).includes(RESULT),
			}).toEqual({ a: ownResult ? 1 : 0, b: ownResult ? 0 : 1, c: 0, live: !ownResult });
		},
	);

	it.each([
		["a branch's session_branch hook", "branch"],
		["a switch's session_switch hook", "switch"],
	] as const)(
		"%s that waits for the session's writes while the reply's capture ends finishes, and the reply lands in A",
		async (_case, transition) => {
			using tempDir = TempDir.createSync("@omp-teardown-hook-settles-writes-");
			const REPLY = "MARK_REPLY_SETTLED_BY_A_HOOK";
			const live: { session?: AgentSession; release?: () => void } = {};
			let settled: string | undefined;
			const settleInHook = async () => {
				const session = live.session;
				if (!session || !live.release) return;
				live.session = undefined;
				live.release();
				const bound = Promise.withResolvers<string>();
				const timer = setTimeout(() => bound.resolve("timed out"), 3_000);
				try {
					settled = await Promise.race([outcomeOf(session.settleInFlightMessagePersistence()), bound.promise]);
				} finally {
					clearTimeout(timer);
				}
			};
			const hook: ExtensionFactory = pi => {
				if (transition === "branch") pi.on("session_branch", settleInHook);
				else pi.on("session_switch", settleInHook);
			};
			const { a, b, session } = await runA(tempDir, { extensions: [hook] });
			const pending = pendingReply(session, REPLY, "call_settled_by_a_hook");
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			await pending.entered;
			Object.assign(live, { session, release: pending.release });
			try {
				const outcome = await outcomeOf(
					transition === "branch"
						? session.branch(entryOf(session, A_LATER)).then(result => !result.cancelled)
						: session.switchSession(b),
				);
				await session.settleInFlightMessagePersistence();
				await session.sessionManager.flush();
				const current = session.sessionManager.getSessionFile();
				expect({ outcome, settled, a: await writesIn(a, REPLY), current: await writesIn(current, REPLY) }).toEqual({
					outcome: "ran: true",
					settled: "ran: undefined",
					a: 1,
					current: 0,
				});
			} finally {
				pending.release();
			}
		},
	);

	it("an event the switch's pause kept behind a pending reply lands in A once a switch to B commits", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-drained-behind-reply-");
		const KEPT = "MARK_KEPT_BEHIND_A_PENDING_REPLY";
		const { a, b, session } = await runA(tempDir);
		const pending = pendingReply(session, "MARK_PENDING_REPLY", "call_before_the_switch");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		// The switch's abort makes the agent emit one more event: the pause keeps it, and its drain queues it behind
		// the reply, for A.
		const abort = session.agent.abort.bind(session.agent);
		spyOn(session.agent, "abort").mockImplementationOnce(reason => {
			abort(reason);
			emitted(session, KEPT);
		});
		try {
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
		} finally {
			pending.release();
		}
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect({ a: await writesIn(a, KEPT), b: await writesIn(b, KEPT) }).toEqual({ a: 1, b: 0 });
	});

	it.each(["switch", "branch"] as const)(
		"a completed message queued before a committed %s is written once to the journal of its run",
		async transition => {
			using tempDir = TempDir.createSync("@omp-teardown-queued-before-transition-");
			const QUEUED = "MARK_QUEUED_BEFORE_TRANSITION";
			const { a, b, session } = await runA(tempDir);
			const pending = pendingReply(session, "MARK_PENDING_BEFORE_TRANSITION", "call_before_transition");
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			await pending.entered;
			emitted(session, QUEUED);
			try {
				const outcome = await outcomeOf(
					transition === "switch"
						? session.switchSession(b)
						: session.branch(entryOf(session, A_LATER)).then(result => !result.cancelled),
				);
				expect(outcome).toBe("ran: true");
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const current = session.sessionManager.getSessionFile();
			expect({ a: await writesIn(a, QUEUED), current: await writesIn(current, QUEUED) }).toEqual({
				a: 1,
				current: 0,
			});
		},
	);

	it("a capture's own reply is written to the sibling journal the store moved its run to", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-capture-move-off-");
		const REPLY = "MARK_CAPTURE_ACROSS_STORE_MOVE";
		const { a, session } = await runA(tempDir);
		const pending = pendingReply(session, REPLY, "call_before_store_move");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		let sibling: string | undefined;
		try {
			await Bun.write(
				a,
				`${JSON.stringify({ type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: tempDir.path() })}\n`,
			);
			session.sessionManager.appendMessage({
				role: "user",
				content: "claims the replaced journal",
				timestamp: Date.now(),
			});
			await session.sessionManager.flush();
			sibling = session.sessionManager.getSessionFile();
			expect(sibling).toBeDefined();
			expect(sibling).not.toBe(a);
		} finally {
			pending.release();
		}
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect({ a: await writesIn(a, REPLY), sibling: await writesIn(sibling, REPLY) }).toEqual({ a: 0, sibling: 1 });
	});

	it("reports one LeftTranscriptWriteError when the journal left by a pending reply refuses to open", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-capture-write-refused-");
		const REPLY = "MARK_REFUSED_PENDING_REPLY";
		const { a, b, session } = await runA(tempDir);
		const pending = pendingReply(session, REPLY, "call_refused");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const reported: Error[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error => reported.push(error));
		try {
			try {
				expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
				const open = SessionManager.open.bind(SessionManager);
				spyOn(SessionManager, "open").mockImplementation(async (file, ...options) => {
					if (file === a) throw new Error("injected: the outgoing journal refuses to open");
					return open(file, ...options);
				});
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect(reported.map(error => error instanceof LeftTranscriptWriteError && error.message.includes(a))).toEqual([
				true,
			]);
			expect({ a: await writesIn(a, REPLY), b: await writesIn(b, REPLY) }).toEqual({ a: 0, b: 0 });
		} finally {
			unsubscribe();
		}
	});

	it.each([
		["another journal", false],
		["the original journal", true],
	] as const)(
		"a whole-session fork preserves the pending reply and its result after switching to %s",
		async (_case, returnToA) => {
			using tempDir = TempDir.createSync("@omp-teardown-fork-then-switch-");
			const REPLY = "MARK_REPLY_CARRIED_BY_FORK";
			const RESULT = "MARK_RESULT_CARRIED_BY_FORK";
			const { a, b, session } = await runA(tempDir);
			const callId = "call_carried_by_fork";
			const pending = pendingReply(session, REPLY, callId);
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			resultOf(session, callId, RESULT);
			await pending.entered;
			let copy: string | undefined;
			try {
				expect(await session.fork()).toBe(true);
				copy = session.sessionManager.getSessionFile();
				expect(copy).toBeDefined();
				expect(copy).not.toBe(a);
				const target = returnToA ? a : b;
				expect(await session.switchSession(target)).toBe(true);
				expect(session.sessionManager.getSessionFile()).toBe(target);
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				a: [await writesIn(a, REPLY), await writesIn(a, RESULT)],
				fork: [await writesIn(copy, REPLY), await writesIn(copy, RESULT)],
				b: [await writesIn(b, REPLY), await writesIn(b, RESULT)],
			}).toEqual({ a: [1, 1], fork: [1, 1], b: [0, 0] });
		},
	);

	async function replaceJournalInChild(a: string, cwd: string): Promise<void> {
		const foreign = {
			type: "session",
			version: 3,
			id: crypto.randomUUID(),
			timestamp: new Date().toISOString(),
			cwd,
		};
		const child = Bun.spawn(
			[
				process.execPath,
				"--eval",
				"await Bun.write(process.argv[1], process.argv[2] + '\\n')",
				a,
				JSON.stringify(foreign),
			],
			{
				stderr: "inherit",
				signal: AbortSignal.timeout(10_000),
			},
		);
		expect(await child.exited).toBe(0);
	}

	it.each([
		["without a queued B write", false],
		["with a queued B write", true],
	] as const)("a returned-to journal follows its own move-off %s", async (_case, queued) => {
		using tempDir = TempDir.createSync("@omp-pending-return-to-origin-");
		const { a, b, session } = await runA(tempDir);
		const marker = "MARK_RETURNED_TO_ORIGIN";
		const pending = pendingReply(session, marker, "call_after_return");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		let sibling: string | undefined;
		const errors: Error[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error => errors.push(error));
		try {
			try {
				expect(await session.switchSession(b)).toBe(true);
				if (queued) emitted(session, "MARK_B_WRITE_WHILE_A_IS_PENDING");
				expect(await session.switchSession(a)).toBe(true);
				await replaceJournalInChild(a, tempDir.path());
				session.sessionManager.appendMessage({
					role: "user",
					content: "forces the live writer to check the path",
					timestamp: Date.now(),
				});
				await session.sessionManager.flush();
				sibling = session.sessionManager.getSessionFile();
				expect(sibling).toBeDefined();
				expect(sibling).not.toBe(a);
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				foreign: await writesIn(a, marker),
				sibling: await writesIn(sibling, marker),
				b: await writesIn(b, marker),
				errors,
			}).toEqual({ foreign: 0, sibling: 1, b: 0, errors: [] });
		} finally {
			unsubscribe();
		}
	});

	it("refuses a deferred reply when another process replaced its journal and no writer followed it", async () => {
		using tempDir = TempDir.createSync("@omp-pending-foreign-journal-");
		const { a, b, session } = await runA(tempDir);
		const marker = "MARK_REPLY_REFUSED_BY_FOREIGN_HEADER";
		const pending = pendingReply(session, marker, "call_before_foreign_header");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const errors: Error[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error => errors.push(error));
		try {
			try {
				expect(await session.switchSession(b)).toBe(true);
				await replaceJournalInChild(a, tempDir.path());
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				a: await writesIn(a, marker),
				b: await writesIn(b, marker),
				errors: errors.map(error => error instanceof LeftTranscriptWriteError && error.sessionFile === a),
			}).toEqual({ a: 0, b: 0, errors: [true] });
		} finally {
			unsubscribe();
		}
	});

	it("a late result of a reply whose own write was refused is not written again, and is reported once", async () => {
		using tempDir = TempDir.createSync("@omp-pending-refused-late-result-");
		const { a, b, session } = await runA(tempDir);
		const REPLY = "MARK_REFUSED_REPLY";
		const RESULT = "MARK_RESULT_OF_THE_REFUSED_REPLY";
		const callId = "call_of_the_refused_reply";
		const pending = pendingReply(session, REPLY, callId);
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const errors: Error[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error => errors.push(error));
		try {
			try {
				expect(await session.switchSession(b)).toBe(true);
				await replaceJournalInChild(a, tempDir.path());
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			// The reply's own write was refused, so its owner holds no journal that took it. Its result arrives
			// after that: it follows the reply, which means it is written nowhere either, and the refusal the
			// user and the agent are shown stays the one the reply already made.
			resultOf(session, callId, RESULT);
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				a: [await writesIn(a, REPLY), await writesIn(a, RESULT)],
				b: [await writesIn(b, REPLY), await writesIn(b, RESULT)],
				refusals: errors.map(error => error instanceof LeftTranscriptWriteError && error.sessionFile === a),
			}).toEqual({ a: [0, 0], b: [0, 0], refusals: [true] });
		} finally {
			unsubscribe();
		}
	});

	it.each([
		["without a competing lease", false],
		["while another process holds the lease", true],
	] as const)("a parked reply and late result share one journal %s", async (_case, contested) => {
		using tempDir = TempDir.createSync("@omp-pending-contested-");
		const staged = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				staged.resolve();
				await proceed.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const aId = session.sessionManager.getSessionId();
		const reply = "MARK_CONTESTED_PENDING_REPLY";
		const result = "MARK_CONTESTED_LATE_RESULT";
		const pending = pendingReply(session, reply, "call_on_contested_journal");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const switching = outcomeOf(session.switchSession(b));
		await using holder = contested
			? await LeaseProcess.start({ dsn: "", table: "", leaseTable: "", storage: "file" }, tempDir.join("holder"))
			: undefined;
		try {
			await staged.promise;
			pending.release();
			await session.settleInFlightMessagePersistence();
			expect(await writesIn(a, reply)).toBe(0);
			if (holder)
				expect((await holder.run({ op: "hold", file: a, sessionDir: path.dirname(a) })).sessionId).toBe(aId);
			proceed.resolve();
			expect(await switching).toBe("ran: true");
			await session.settleInFlightMessagePersistence();
			resultOf(session, "call_on_contested_journal", result);
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const files = (await fs.promises.readdir(path.dirname(a))).filter(file => file.endsWith(".jsonl"));
			const pairs = await Promise.all(
				files.map(async file => {
					const full = path.join(path.dirname(a), file);
					return [await writesIn(full, reply), await writesIn(full, result)];
				}),
			);
			expect({
				matches: pairs.filter(pair => pair.some(Boolean)).sort(),
				a: [await writesIn(a, reply), await writesIn(a, result)],
				b: [await writesIn(b, reply), await writesIn(b, result)],
			}).toEqual({ matches: [[1, 1]], a: contested ? [0, 0] : [1, 1], b: [0, 0] });
		} finally {
			pending.release();
			proceed.resolve();
			await switching;
		}
	});

	it.each([
		["on commit", false],
		["on disposal before commit", true],
	] as const)("a parked reply precedes its paused result %s", async (_case, disposed) => {
		using tempDir = TempDir.createSync("@omp-pending-reply-disposal-order-");
		const staged = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				staged.resolve();
				await proceed.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const pending = pendingReply(session, "MARK_DISPOSE_TOOL_CALL", "call_before_dispose");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const switching = outcomeOf(session.switchSession(b));
		try {
			await staged.promise;
			pending.release();
			await session.settleInFlightMessagePersistence();
			resultOf(session, "call_before_dispose", "MARK_DISPOSE_TOOL_RESULT");
			if (disposed) {
				await session.dispose({ drainTimeoutMs: 50 });
				openSessions.splice(openSessions.indexOf(session), 1);
			}
			proceed.resolve();
			const outcome = await switching;
			if (disposed) expect(outcome).toMatch(/^failed: The session was disposed/);
			else expect(outcome).toBe("ran: true");
			await session.settleInFlightMessagePersistence();
			const markers = /MARK_DISPOSE_TOOL_(?:CALL|RESULT)/g;
			expect({ a: (await Bun.file(a).text()).match(markers), b: (await Bun.file(b).text()).match(markers) }).toEqual(
				{ a: ["MARK_DISPOSE_TOOL_CALL", "MARK_DISPOSE_TOOL_RESULT"], b: null },
			);
		} finally {
			pending.release();
			proceed.resolve();
			await switching;
		}
	});

	it.each([
		["without navigation", false],
		["after navigation", true],
	] as const)("a capture kept through /tree writes on its old branch %s", async (_case, navigate) => {
		using tempDir = TempDir.createSync("@omp-pending-reply-tree-");
		const { session } = await runA(tempDir);
		const { sessionManager: manager } = session;
		const oldLeaf = manager.getLeafId();
		const marker = "MARK_REPLY_ON_LEFT_TREE_BRANCH";
		const pending = pendingReply(session, marker, "call_on_left_tree_branch");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		let selected = oldLeaf;
		try {
			if (navigate) {
				expect(
					(await session.navigateTree(entryOf(session, A_ROOT), { requireIdle: true, origin: "outside" }))
						.cancelled,
				).toBe(false);
				selected = manager.getLeafId();
				expect(selected).not.toBe(oldLeaf);
			}
		} finally {
			pending.release();
		}
		await session.settleInFlightMessagePersistence();
		const entries = manager
			.getEntries()
			.filter(entry => entry.type === "message" && JSON.stringify(entry.message).includes(marker));
		expect(entries.map(entry => entry.parentId)).toEqual([oldLeaf]);
		const replyId = entries[0].id;
		const result = "MARK_RESULT_ON_LEFT_TREE_BRANCH";
		resultOf(session, "call_on_left_tree_branch", result);
		await session.settleInFlightMessagePersistence();
		await manager.flush();
		const results = manager
			.getEntries()
			.filter(entry => entry.type === "message" && JSON.stringify(entry.message).includes(result));
		expect(results.map(entry => entry.parentId)).toEqual([replyId]);
		expect(manager.getLeafId()).toBe(navigate ? selected : results[0].id);
		expect(JSON.stringify(session.messages).includes(marker)).toBe(!navigate);
		expect(JSON.stringify(session.messages).includes(result)).toBe(!navigate);
	});

	it.each([
		["every journal still holds its own", "none"],
		["the first journal was replaced", "first"],
		["both journals were replaced", "both"],
		["both journals were replaced and the writer's own close fails", "close"],
		["one replaced journal holds two parked replies", "same"],
		["a parked reply and a paused result for a written reply are refused", "written"],
		["a parked reply and a paused result for an unwritten reply are refused", "unwritten"],
		["a parked reply and an unowned checkpoint write are refused", "checkpoint"],
	] as const)("disposal writes each parked reply to its own journal when %s", async (_case, shape) => {
		using tempDir = TempDir.createSync("@omp-pending-dispose-shapes-");
		const staged = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let holdSecondSwitch = false;
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				if (!holdSecondSwitch) return;
				staged.resolve();
				await resume.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const c = await writeJournal(tempDir.join("c"), tempDir.path(), ["third journal"]);
		const firstMark = "MARK_FIRST_PROBE_REPLY";
		const secondMark = "MARK_SECOND_PROBE_REPLY";
		const resultMark = "MARK_PAUSED_PROBE_RESULT";
		const firstCall = "call_dispose_first";
		const secondCall = "call_dispose_second";
		const CLOSE = "injected final writer close failure";
		const first = pendingReply(session, firstMark, firstCall);
		let second: typeof first | undefined;
		let switching: Promise<string> | undefined;
		session.agent.emitExternalEvent({ type: "message_end", message: first.reply });
		await first.entered;
		try {
			const queueSecond = () => {
				second = pendingReply(session, secondMark, secondCall);
				session.agent.emitExternalEvent({ type: "message_end", message: second.reply });
				return second;
			};
			// Two parked replies for one journal, rather than one each for two.
			const sameJournalReply = shape === "same" ? queueSecond() : undefined;
			expect(await session.switchSession(b)).toBe(true);
			const pausedResult = shape === "written" || shape === "unwritten";
			if (pausedResult) {
				// The reply's own write lands, or is refused, before the pause: its late result is the second
				// outstanding write, and it belongs to the journal the reply chose either way.
				if (shape === "unwritten") await replaceJournalInChild(a, tempDir.path());
				first.release();
				await session.settleInFlightMessagePersistence();
				expect(await writesIn(a, firstMark)).toBe(shape === "written" ? 1 : 0);
			}
			const otherReply = shape === "checkpoint" ? undefined : (sameJournalReply ?? queueSecond());
			if (pausedResult) await otherReply?.entered;
			holdSecondSwitch = true;
			switching = outcomeOf(session.switchSession(c));
			await Promise.race([
				staged.promise,
				switching.then(outcome => {
					throw new Error(outcome);
				}),
			]);
			expect(session.sessionManager.getSessionFile()).toBe(c);
			first.release();
			otherReply?.release();
			await session.settleInFlightMessagePersistence();
			if (pausedResult) resultOf(session, firstCall, resultMark);
			// A message the pause keeps for the journal the transition started on, owned by no reply.
			if (shape === "checkpoint") emitted(session, secondMark);
			expect(await writesIn(a, firstMark)).toBe(shape === "written" ? 1 : 0);
			expect(await writesIn(shape === "same" ? a : b, secondMark)).toBe(0);
			if (shape !== "none") await replaceJournalInChild(a, tempDir.path());
			if (shape === "both" || shape === "close" || pausedResult || shape === "checkpoint") {
				await replaceJournalInChild(b, tempDir.path());
			}
			const closeFailure = new Error(CLOSE);
			if (shape === "close") {
				spyOn(session.sessionManager, "close").mockImplementationOnce(async () => {
					throw closeFailure;
				});
			}
			const failure = await session.dispose({ drainTimeoutMs: 50 }).then(
				() => undefined,
				(error: unknown) => error,
			);
			openSessions.splice(openSessions.indexOf(session), 1);
			// Which transcripts refused, in the order their writes were attempted; the same file twice when one
			// transcript refused two of them.
			const refusedFiles =
				shape === "both" || shape === "close" || pausedResult || shape === "checkpoint"
					? [a, b]
					: shape === "same"
						? [a, a]
						: shape === "first"
							? [a]
							: [];
			const causes = failure instanceof AggregateError ? failure.errors : failure ? [failure] : [];
			// A close failure is carried ahead of the refusals it must not hide.
			const refusals = shape === "close" ? causes.slice(1) : causes;
			const message = failure instanceof Error ? failure.message : "";
			// Every refusal keeps its own cause, and the one message a reader is shown names every transcript
			// among them, once each, however many refused and whatever else failed alongside them. The exit paths
			// ask whether the rejection holds the failure they know, by identity, through `disposalFailures`:
			// wrapping the close failure must not change that answer, or the process stops exiting cleanly.
			expect({
				refusals: refusals.map((error: Error) => [a, b, c].find(file => error.message.includes(file))),
				mentions: [a, b, c].map(file => message.split(file).length - 1),
				aggregated: failure instanceof AggregateError,
				namesClose: message.includes(CLOSE),
				holdsClose: disposalFailures(failure).includes(closeFailure),
				a: [await writesIn(a, firstMark), await writesIn(a, secondMark), await writesIn(a, resultMark)],
				b: [await writesIn(b, firstMark), await writesIn(b, secondMark), await writesIn(b, resultMark)],
				c: [await writesIn(c, firstMark), await writesIn(c, secondMark), await writesIn(c, resultMark)],
			}).toEqual({
				refusals: refusedFiles,
				mentions: [refusedFiles.includes(a) ? 1 : 0, refusedFiles.includes(b) ? 1 : 0, 0],
				aggregated: refusedFiles.length > 1,
				namesClose: shape === "close",
				holdsClose: shape === "close",
				a: [shape === "none" ? 1 : 0, 0, 0],
				b: [0, shape === "none" || shape === "first" ? 1 : 0, 0],
				c: [0, 0, 0],
			});
			if (refusedFiles.length > 1 && shape !== "close") {
				expect(message).toBe(
					`${refusedFiles.length} writes a session disposal had to finish were refused, by ${[
						...new Set(refusedFiles),
					].join(", ")}`,
				);
			}
		} finally {
			first.release();
			second?.release();
			resume.resolve();
			await switching;
		}
	});

	it("a store that refuses the kept write and the close at once reports that one failure once", async () => {
		using tempDir = TempDir.createSync("@omp-pending-dispose-one-failure-");
		const REPLY = "MARK_ONE_FAILURE_REPLY";
		const RESULT = "MARK_ONE_FAILURE_RESULT";
		const staged = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				staged.resolve();
				await proceed.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const callId = "call_one_failure";
		const pending = pendingReply(session, REPLY, callId);
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const switching = outcomeOf(session.switchSession(b));
		try {
			await staged.promise;
			resultOf(session, callId, RESULT);
			// Exactly one write for disposal to finish — the reply and its result, to the journal the run wrote.
			// Two of them would make the kept-write failure an aggregate, which is a different error object and a
			// different case from the one this row is for.
			// A store refusing at teardown fails that write and the writer's own close with the same latched
			// object: one failure, and the caller that asks what it is must not be handed it twice inside a
			// wrapper it does not recognise.
			const latched = new Error("injected latched store failure at teardown");
			let keptWriteAttempts = 0;
			let closeAttempts = 0;
			// By the time the hook runs the manager is already on B, so the write disposal must finish for A goes
			// through a detached writer. That writer and the live one fail with the same object.
			const open = SessionManager.open.bind(SessionManager);
			spyOn(SessionManager, "open").mockImplementation(async (...args: Parameters<typeof SessionManager.open>) => {
				const writer = await open(...args);
				if (args[0] !== a) return writer;
				spyOn(writer, "flush").mockImplementation(async () => {
					keptWriteAttempts++;
					throw latched;
				});
				return writer;
			});
			spyOn(session.sessionManager, "close").mockImplementation(async () => {
				closeAttempts++;
				throw latched;
			});
			const failure = await session.dispose({ drainTimeoutMs: 50 }).then(
				() => undefined,
				(error: unknown) => error,
			);
			openSessions.splice(openSessions.indexOf(session), 1);
			proceed.resolve();
			// Both halves have to have been attempted, or the row would pass for the wrong reason: a rejection
			// that only ever held one failure is the same object trivially.
			expect({
				keptWriteFailed: keptWriteAttempts > 0,
				closeFailed: closeAttempts > 0,
				same: failure === latched,
				aggregated: failure instanceof AggregateError,
				repeats: failure instanceof Error ? failure.message.split(latched.message).length - 1 : 0,
				holds: disposalFailures(failure).includes(latched),
			}).toEqual({
				keptWriteFailed: true,
				closeFailed: true,
				same: true,
				aggregated: false,
				repeats: 1,
				holds: true,
			});
		} finally {
			pending.release();
			proceed.resolve();
			await switching;
		}
	});

	it("disposal writes an unsettled reply and its paused tool result to A together, in order", async () => {
		using tempDir = TempDir.createSync("@omp-pending-dispose-unsettled-");
		const REPLY = "MARK_UNSETTLED_REPLY";
		const RESULT = "MARK_UNSETTLED_RESULT";
		const staged = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				staged.resolve();
				await proceed.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const callId = "call_unsettled_at_dispose";
		const pending = pendingReply(session, REPLY, callId);
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const switching = outcomeOf(session.switchSession(b));
		const markers = /MARK_UNSETTLED_(?:REPLY|RESULT)/g;
		try {
			await staged.promise;
			// The result arrives while the transition's pause holds it and the capture is still running, which is
			// the ordinary state: the reply has an owner, and nothing has parked it.
			resultOf(session, callId, RESULT);
			await session.dispose({ drainTimeoutMs: 50 });
			openSessions.splice(openSessions.indexOf(session), 1);
			proceed.resolve();
			expect(await switching).toMatch(/^failed: The session was disposed/);
			const atDispose = (await Bun.file(a).text()).match(markers);
			// The capture that never ended before disposal ends now: it must not write either of them again.
			pending.release();
			await outcomeOf(session.settleInFlightMessagePersistence());
			expect({
				atDispose,
				afterCapture: (await Bun.file(a).text()).match(markers),
				b: (await Bun.file(b).text()).match(markers),
			}).toEqual({ atDispose: [REPLY, RESULT], afterCapture: [REPLY, RESULT], b: null });
		} finally {
			pending.release();
			proceed.resolve();
			await switching;
		}
	});

	it.each([
		["while the reply's capture still runs", false],
		["once the reply is parked", true],
	] as const)(
		"a reply left in A keeps its late result with it when the session is disposed %s",
		async (_case, parked) => {
			using tempDir = TempDir.createSync("@omp-pending-left-dispose-");
			const staged = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			let hold = false;
			const hook: ExtensionFactory = pi =>
				pi.on("session_switch", async () => {
					if (!hold) return;
					staged.resolve();
					await proceed.promise;
				});
			const { a, b, session } = await runA(tempDir, { extensions: [hook] });
			const c = await writeJournal(tempDir.join("c"), tempDir.path(), ["third journal"]);
			const REPLY = "MARK_LEFT_DISPOSE_REPLY";
			const RESULT = "MARK_LEFT_DISPOSE_RESULT";
			const pending = pendingReply(session, REPLY, "call_left_dispose");
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			await pending.entered;
			let switching: Promise<string> | undefined;
			const markers = /MARK_LEFT_DISPOSE_(?:REPLY|RESULT)/g;
			try {
				expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
				// B to C, held: A's reply is in no journal yet, so its result is paused with B's events.
				hold = true;
				switching = outcomeOf(session.switchSession(c));
				await staged.promise;
				if (parked) {
					pending.release();
					await session.settleInFlightMessagePersistence();
				}
				expect(await writesIn(a, REPLY)).toBe(0);
				resultOf(session, "call_left_dispose", RESULT);
				await session.dispose({ drainTimeoutMs: 50 });
				openSessions.splice(openSessions.indexOf(session), 1);
				proceed.resolve();
				pending.release();
				await outcomeOf(session.settleInFlightMessagePersistence());
				expect({
					a: (await Bun.file(a).text()).match(markers),
					b: (await Bun.file(b).text()).match(markers),
					c: (await Bun.file(c).text()).match(markers),
				}).toEqual({ a: [REPLY, RESULT], b: null, c: null });
			} finally {
				pending.release();
				proceed.resolve();
				await switching;
			}
		},
	);

	it("a pending reply follows its journal through /move when a later switch commits", async () => {
		using tempDir = TempDir.createSync("@omp-pending-moved-journal-");
		const REPLY = "MARK_REPLY_BEFORE_MOVE";
		const { a, b, session } = await runA(tempDir);
		const pending = pendingReply(session, REPLY, "call_before_move");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const target = tempDir.join("moved");
		fs.mkdirSync(target, { recursive: true });
		const reported: string[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error => reported.push(error.message));
		try {
			await session.sessionManager.moveTo(tempDir.path(), target);
			const moved = session.sessionManager.getSessionFile();
			expect(moved).not.toBe(a);
			try {
				expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			// The journal the reply recorded moved with the session: the deferred write opens the file that
			// exists, not the path the move left behind, and nothing is reported to the user or the agent.
			expect({
				moved: await writesIn(moved, REPLY),
				a: await writesIn(a, REPLY),
				b: await writesIn(b, REPLY),
				reported,
			}).toEqual({ moved: 1, a: 0, b: 0, reported: [] });
		} finally {
			unsubscribe();
			pending.release();
		}
	});

	it("a result of a reply left in A goes to A when a fresh reply takes its call id in the same step", async () => {
		using tempDir = TempDir.createSync("@omp-teardown-left-result-raced-");
		const REPLY = "MARK_LEFT_REPLY_RACED";
		const RESULT = "MARK_RESULT_RACED_BY_CALL_ID";
		const { a, b, session } = await runA(tempDir);
		const callId = "ollama:0:read";
		const pending = pendingReply(session, REPLY, callId);
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		try {
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
		} finally {
			pending.release();
		}
		await session.settleInFlightMessagePersistence();
		expect(await writesIn(a, REPLY)).toBe(1);
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		// The result is emitted first and a fresh reply takes its call id before either write runs: the result
		// belongs to the reply it was bound to as it was emitted, not to whichever reply holds the id by then.
		resultOf(session, callId, RESULT);
		const fresh = {
			...createAssistantMessage("MARK_B_REPLY_RACED"),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		fresh.content.push({ type: "toolCall", id: callId, name: "read", arguments: { path: "other" } });
		fresh.stopReason = "toolUse";
		session.agent.emitExternalEvent({ type: "message_end", message: fresh });
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect({ a: await writesIn(a, RESULT), b: await writesIn(b, RESULT) }).toEqual({ a: 1, b: 0 });
	});

	it.each([
		["a committed switch", "switch"],
		["a reload of the same journal", "reload"],
	] as const)("a message queued behind a parked reply is written to A after it through %s", async (_case, kind) => {
		using tempDir = TempDir.createSync("@omp-pending-queued-order-");
		const REPLY = "MARK_PARKED_REPLY_ORDER";
		const QUEUED = "MARK_QUEUED_BEHIND_THE_REPLY";
		const staged = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				staged.resolve();
				await proceed.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const pending = pendingReply(session, REPLY, "call_before_the_queued_message");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		emitted(session, QUEUED);
		const switching = outcomeOf(session.switchSession(kind === "reload" ? a : b));
		try {
			await staged.promise;
			// The capture ends inside the hold, so the reply parks for the transition's decision; the message
			// queued behind it before the transition waits with it instead of overtaking it into A. Neither is
			// on disk while the transition is still undecided, not even when it ends on the journal it started on.
			pending.release();
			await session.settleInFlightMessagePersistence();
			expect({ held: [await writesIn(a, REPLY), await writesIn(a, QUEUED)] }).toEqual({ held: [0, 0] });
			proceed.resolve();
			expect(await switching).toBe("ran: true");
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const written = await Bun.file(a).text();
			expect({
				reply: await writesIn(a, REPLY),
				queued: await writesIn(a, QUEUED),
				inOrder: written.indexOf(REPLY) < written.indexOf(QUEUED),
				b: [await writesIn(b, REPLY), await writesIn(b, QUEUED)],
			}).toEqual({ reply: 1, queued: 1, inOrder: true, b: [0, 0] });
		} finally {
			pending.release();
			proceed.resolve();
			await switching;
		}
	});

	it("a message emitted after a reply parks is written to A after it when the switch commits", async () => {
		using tempDir = TempDir.createSync("@omp-pending-parked-order-");
		const REPLY = "MARK_PARKED_REPLY_FIRST";
		const LATER = "MARK_MESSAGE_EMITTED_AFTER_THE_PARK";
		const staged = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const hook: ExtensionFactory = pi =>
			pi.on("session_switch", async () => {
				staged.resolve();
				await proceed.promise;
			});
		const { a, b, session } = await runA(tempDir, { extensions: [hook] });
		const pending = pendingReply(session, REPLY, "call_parked_before_the_later_message");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const switching = outcomeOf(session.switchSession(b));
		try {
			await staged.promise;
			// The capture ends inside the hold, so the reply parks for the transition's decision. The message
			// emitted after it is kept by the pause and written by the release, inside the transition, while the
			// parked reply waits for the unpark the transition only schedules as it ends.
			pending.release();
			await session.settleInFlightMessagePersistence();
			expect(await writesIn(a, REPLY)).toBe(0);
			emitted(session, LATER);
			proceed.resolve();
			expect(await switching).toBe("ran: true");
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const written = await Bun.file(a).text();
			const reopened = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			openManagers.push(reopened);
			expect({
				reply: await writesIn(a, REPLY),
				later: await writesIn(a, LATER),
				inOrder: written.indexOf(REPLY) < written.indexOf(LATER),
				replayed: JSON.stringify(reopened.buildSessionContext().messages).match(
					/MARK_(?:PARKED_REPLY_FIRST|MESSAGE_EMITTED_AFTER_THE_PARK)/g,
				),
				b: [await writesIn(b, REPLY), await writesIn(b, LATER)],
			}).toEqual({ reply: 1, later: 1, inOrder: true, replayed: [REPLY, LATER], b: [0, 0] });
		} finally {
			pending.release();
			proceed.resolve();
			await switching;
		}
	});

	it("a result paused by a switch that rolls back reaches A once the capture ends after it", async () => {
		using tempDir = TempDir.createSync("@omp-pending-rollback-result-");
		const REPLY = "MARK_ROLLED_BACK_REPLY";
		const RESULT = "MARK_ROLLED_BACK_RESULT";
		const { a, b, session } = await runA(tempDir);
		const callId = "call_paused_by_a_rollback";
		const pending = pendingReply(session, REPLY, callId);
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		resultOf(session, callId, RESULT);
		spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			throw new Error("injected failure in the publish step");
		});
		// The capture ends only after the transition has settled, so the reply's write decides its journal with no
		// transition running and its result must follow it there.
		expect(await outcomeOf(session.switchSession(b))).toMatch(/^failed:/);
		pending.release();
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect({
			reply: await writesIn(a, REPLY),
			result: await writesIn(a, RESULT),
			b: [await writesIn(b, REPLY), await writesIn(b, RESULT)],
		}).toEqual({ reply: 1, result: 1, b: [0, 0] });
	});

	it.each([
		["a separate id", false],
		["the same id in its header", true],
	] as const)(
		"a reply held from A stays in A when the session adopts and leaves a journal with %s",
		async (_case, duplicate) => {
			using tempDir = TempDir.createSync("@omp-pending-adopted-id-");
			const { a, b, session } = await runA(tempDir);
			const originalId = session.sessionManager.getSessionId();
			const c = await writeJournal(tempDir.join("c"), tempDir.path(), ["intermediate journal"]);
			const d = await writeJournal(tempDir.join("d"), tempDir.path(), ["final journal"]);
			if (duplicate) {
				// B is a different transcript that happens to carry A's id in its header: adopting it is not a move
				// of A, and A's reply belongs to A.
				const lines = (await Bun.file(b).text()).split("\n");
				const header = lines.findIndex(line => line.trim() && JSON.parse(line).type === "session");
				expect(header).toBeGreaterThanOrEqual(0);
				lines[header] = JSON.stringify({ ...JSON.parse(lines[header]), id: originalId });
				await Bun.write(b, lines.join("\n"));
			}
			const MARK = "MARK_REPLY_OF_THE_ADOPTED_ID";
			const pending = pendingReply(session, MARK, "call_from_a");
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			await pending.entered;
			try {
				expect(await outcomeOf(session.switchSession(c))).toBe("ran: true");
				expect(session.sessionManager.getSessionId()).not.toBe(originalId);
				expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
				expect(session.sessionManager.getSessionId() === originalId).toBe(duplicate);
				expect(await outcomeOf(session.switchSession(d))).toBe("ran: true");
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			expect({
				a: await writesIn(a, MARK),
				b: await writesIn(b, MARK),
				c: await writesIn(c, MARK),
				d: await writesIn(d, MARK),
			}).toEqual({ a: 1, b: 0, c: 0, d: 0 });
		},
	);

	it("the diagnostic of a refused deferred write says the write was pending, not emitted during a transition", async () => {
		using tempDir = TempDir.createSync("@omp-pending-refused-diagnostic-");
		const REPLY = "MARK_REFUSED_PENDING_REPLY";
		const { a, b, session } = await runA(tempDir);
		const pending = pendingReply(session, REPLY, "call_refused");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const diagnostics = spyOn(logger, "error");
		const reported: Error[] = [];
		const unsubscribe = session.sessionManager.onPersistenceError(error => reported.push(error));
		try {
			try {
				expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
				const open = SessionManager.open.bind(SessionManager);
				spyOn(SessionManager, "open").mockImplementation(async (file, ...options) => {
					if (file === a) throw new Error("injected: the outgoing journal refuses to open");
					return open(file, ...options);
				});
			} finally {
				pending.release();
			}
			await session.settleInFlightMessagePersistence();
			await session.sessionManager.flush();
			const logged = diagnostics.mock.calls
				.filter(([message]) => message === "Session persistence error.")
				.map(([, context]) => context?.error);
			expect({
				reported: reported.map(error => error instanceof LeftTranscriptWriteError && error.sessionFile === a),
				logged,
				a: await writesIn(a, REPLY),
				b: await writesIn(b, REPLY),
			}).toEqual({
				reported: [true],
				logged: [expect.stringContaining("pending when the session left")],
				a: 0,
				b: 0,
			});
		} finally {
			unsubscribe();
		}
	});

	it("a reply whose capture ends inside /move, after it repoints the writer, lands in the moved journal", async () => {
		using tempDir = TempDir.createSync("@omp-pending-move-window-");
		const { a, session } = await runA(tempDir);
		const manager = session.sessionManager as SessionManager;
		const target = tempDir.join("moved");
		fs.mkdirSync(target, { recursive: true });
		const MARK = "MARK_REPLY_SETTLED_INSIDE_THE_MOVE";
		const pending = pendingReply(session, MARK, "call_inside_the_move");
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		const inWindow = Promise.withResolvers<void>();
		const finishMove = Promise.withResolvers<void>();
		const flush = manager.flush.bind(manager);
		let relocations = 0;
		const unsubscribe = manager.onSessionRelocated(() => {
			relocations++;
		});
		// Hold the move between repointing the writer and reporting it: the window the reply's write has to cross.
		spyOn(manager, "flush").mockImplementationOnce(async () => {
			inWindow.resolve();
			await finishMove.promise;
			await flush();
		});
		const reported: string[] = [];
		const unsubscribeErrors = manager.onPersistenceError(error => reported.push(error.message));
		const moving = outcomeOf(manager.moveTo(tempDir.path(), target));
		try {
			await inWindow.promise;
			const moved = manager.getSessionFile();
			expect(moved).toBe(path.join(target, path.basename(a)));
			expect(relocations).toBe(0);
			pending.release();
			await session.settleInFlightMessagePersistence();
			await flush();
			finishMove.resolve();
			expect(await moving).toBe("ran: undefined");
			expect({
				moved: await writesIn(moved, MARK),
				old: await writesIn(a, MARK),
				relocations,
				reported,
			}).toEqual({ moved: 1, old: 0, relocations: 1, reported: [] });
		} finally {
			pending.release();
			finishMove.resolve();
			await moving;
			unsubscribe();
			unsubscribeErrors();
		}
	});

	it.each([
		["a fresh id", false],
		["the id it already had", true],
	] as const)(
		"a reply held from A reaches the journal its run wrote when a new session starts with %s",
		async (_case, reuse) => {
			using tempDir = TempDir.createSync("@omp-pending-reset-id-");
			const { a, session } = await runA(tempDir);
			const originalId = session.sessionManager.getSessionId();
			const MARK = "MARK_REPLY_BEFORE_THE_RESET";
			const pending = pendingReply(session, MARK, "call_before_the_reset");
			session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
			await pending.entered;
			const reported: string[] = [];
			const unsubscribe = session.sessionManager.onPersistenceError(error => reported.push(error.message));
			let reset: string | undefined;
			try {
				const options = { sessionDir: tempDir.join("fresh"), ...(reuse ? { sessionId: originalId } : {}) };
				expect(await outcomeOf(session.newSession(options))).toBe("ran: true");
				reset = session.sessionManager.getSessionFile();
				expect(reset).not.toBe(a);
				expect(session.sessionManager.getSessionId() === originalId).toBe(reuse);
			} finally {
				pending.release();
			}
			try {
				await session.settleInFlightMessagePersistence();
				await session.sessionManager.flush();
				const directory = path.dirname(a);
				const written = await Promise.all(
					(await fs.promises.readdir(directory))
						.filter(file => file.endsWith(".jsonl"))
						.map(async file => {
							const full = path.join(directory, file);
							return [full, await writesIn(full, MARK)] as const;
						}),
				);
				const holding = written.filter(([, count]) => count > 0).map(([file]) => file);
				const selected = holding.length === 1 ? holding[0] : undefined;
				let replayed = "";
				if (selected) {
					const reopened = await SessionManager.open(selected, directory, new FileSessionStorage(), {
						suppressBreadcrumb: true,
					});
					openManagers.push(reopened);
					replayed = JSON.stringify(reopened.buildSessionContext().messages);
				}
				// The reply goes to the journal its run wrote, and the new session's journal never takes it. With
				// the id reused, that journal is no longer A: one session id holds one journal, so the store moves
				// the transcript the new session took the id from onto a sibling under an id of its own, and the
				// reply follows the transcript there. That sibling is a resumable fork of A — the picker finds it
				// in A's own directory and labels it a fork of the old id — so reopening it replays A's turns and
				// then the reply, which is what says the reply is still part of the conversation it was made in.
				// One copy of the reply, counted over the entries and not the files that hold them. Nothing is
				// refused, so nothing is reported.
				expect({
					copies: written.reduce((total, [, count]) => total + count, 0),
					selectedIsA: selected === a,
					replays: replayed.match(new RegExp(`${A_ROOT}|${A_LATER}|${MARK}`, "g")),
					reset: await writesIn(reset, MARK),
					reported,
				}).toEqual({
					copies: 1,
					selectedIsA: !reuse,
					replays: [A_ROOT, A_LATER, MARK],
					reset: 0,
					reported: [],
				});
			} finally {
				unsubscribe();
			}
		},
	);

	it("a detached close leaves a live relocation in place for the reply's late result", async () => {
		using tempDir = TempDir.createSync("@omp-pending-detached-close-relocation-");
		const { a, b, session } = await runA(tempDir);
		const callId = "call_retarget_guard";
		const replyMark = "MARK_DETACHED_REPLY";
		const resultMark = "MARK_DETACHED_LATE_RESULT";
		const pending = pendingReply(session, replyMark, callId);
		const reachedDrain = Promise.withResolvers<void>();
		const releaseDrain = Promise.withResolvers<void>();
		const live = session.sessionManager;
		const storage = live.getStorage();
		const drain = storage.drain.bind(storage);
		const open = SessionManager.open.bind(SessionManager);
		let closing = false;
		let closeDrains = 0;
		let detached: SessionManager | undefined;
		const reported: string[] = [];
		const stopReports = live.onPersistenceError(error => reported.push(error.message));
		let notices = 0;
		const stopNotices = live.onSessionRelocated(from => {
			if (from === a) notices++;
		});
		session.agent.emitExternalEvent({ type: "message_end", message: pending.reply });
		await pending.entered;
		try {
			expect(await session.switchSession(b)).toBe(true);
			spyOn(SessionManager, "open").mockImplementation(async (...args: Parameters<typeof SessionManager.open>) => {
				const writer = await open(...args);
				if (args[0] !== a || !args[3]?.expectedSessionId) return writer;
				detached = writer;
				const close = writer.close.bind(writer);
				spyOn(writer, "close").mockImplementationOnce(async () => {
					closing = true;
					await close();
				});
				return writer;
			});
			spyOn(storage, "drain").mockImplementation(async file => {
				await drain(file);
				// The ordinary file close drains once while holding the claim, then once after releasing it.
				if (closing && file === a && ++closeDrains === 2) {
					closing = false;
					reachedDrain.resolve();
					await releaseDrain.promise;
				}
			});
			pending.release();
			const settling = session.settleInFlightMessagePersistence();
			await Promise.race([
				reachedDrain.promise,
				settling.then(() => {
					throw new Error("The detached close did not reach its post-claim drain");
				}),
			]);
			expect(detached?.getSessionFile()).toBe(a);
			expect(await writesIn(a, replyMark)).toBe(1);
			// The journal is relocated while that detached write is still closing: its own retarget must not put
			// the journal back at the path it opened, or the late result would follow it to a file nothing writes.
			expect(await session.switchSession(a)).toBe(true);
			expect(live.getSessionFile()).toBe(a);
			const movedDir = tempDir.join("detached-move");
			await live.moveTo(tempDir.path(), movedDir);
			const moved = path.join(movedDir, path.basename(a));
			expect(live.getSessionFile()).toBe(moved);
			expect(detached?.getSessionFile()).toBe(a);
			expect(notices).toBe(1);
			await session.switchSession(b);
			releaseDrain.resolve();
			await settling;
			resultOf(session, callId, resultMark);
			await session.settleInFlightMessagePersistence();
			await live.flush();
			expect({
				moved: [await writesIn(moved, replyMark), await writesIn(moved, resultMark)],
				old: [await writesIn(a, replyMark), await writesIn(a, resultMark)],
				other: [await writesIn(b, replyMark), await writesIn(b, resultMark)],
				reports: reported.length,
			}).toEqual({ moved: [1, 1], old: [0, 0], other: [0, 0], reports: 0 });
		} finally {
			pending.release();
			releaseDrain.resolve();
			await session.settleInFlightMessagePersistence();
			stopNotices();
			stopReports();
		}
	});
});
