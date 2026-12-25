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
		return { a, b, session };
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
			const setSessionFile = session.sessionManager.setSessionFile.bind(session.sessionManager);
			spyOn(session.sessionManager, "setSessionFile").mockImplementationOnce(async (...args) => {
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
					spyOn(session.sessionManager, "newSession").mockImplementationOnce(async () => {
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

		it("that fails after it published stays on the new journal, which takes the next event once", async () => {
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
			}).toEqual({ outcome: "failed: injected failure after the publish", moved: true, inNew: 1, inA: 0 });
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
		"a %s after its commit gives up its session only once the outgoing journal has the kept event",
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
			const { a, session } = await runA(tempDir, { extensions: [hook] });
			if (transition === "/new") {
				// The event arrives once the manager holds the new journal, before the publish: A's, written there after.
				const newSession = session.sessionManager.newSession.bind(session.sessionManager);
				spyOn(session.sessionManager, "newSession").mockImplementationOnce(async (...args) => {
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
			expect({
				whileWriterHeld,
				outcome,
				moved: current !== a,
				atSettle,
				current: await writesIn(current, MARK),
			}).toEqual({
				whileWriterHeld: "pending",
				outcome: "failed: injected failure after the commit",
				moved: true,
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
			const { a, session } = await runA(tempDir);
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
			const newSession = session.sessionManager.newSession.bind(session.sessionManager);
			spyOn(session.sessionManager, "newSession").mockImplementationOnce(async options => {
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
		const newSession = session.sessionManager.newSession.bind(session.sessionManager);
		spyOn(session.sessionManager, "newSession").mockImplementationOnce(async options => {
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
});
