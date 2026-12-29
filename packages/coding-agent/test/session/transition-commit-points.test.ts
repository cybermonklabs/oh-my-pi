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
import { Agent, type AgentMessage, type AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { INTERRUPTED_TURN_ERROR, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import {
	convertToLlm,
	type CustomMessage,
	REWIND_REPORT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TtsrCoordinator } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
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
import { deterministic, generateEveryKindSession, REOPEN_IDS, registerFoldedCards, user } from "./resume-tail-fixture";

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

/** The `error` notices `session` emits from now on. */
function errorNotices(session: AgentSession): string[] {
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.level === "error") notices.push(event.message);
	});
	return notices;
}

/** Probe the provider boundary on both sides of a post-commit fault. */
async function probePromptRecovery(session: AgentSession, restore: () => void) {
	const mock = createMockModel({ handler: { content: ["done"] } });
	session.agent.streamFn = mock.stream;
	const refusal = await outcomeOf(session.prompt("Send while the history cannot be installed"));
	const callsWhileFaulted = mock.calls.length;
	restore();
	const sent = await session.prompt("Send after fixing the fault");
	return {
		refusal,
		callsWhileFaulted,
		sent,
		requests: mock.calls.slice(callsWhileFaulted).map(call => call.context.messages),
	};
}

/** Fail Bash's first hand-back of a transition that rolls back, once the hand-back ran. Reads whether it failed. */
function failFirstShellHandBack(): () => boolean {
	const finish = BashRunner.prototype.finishSessionTransition;
	let failed = false;
	spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
		this: BashRunner,
		...args: Parameters<BashRunner["finishSessionTransition"]>
	) {
		finish.apply(this, args);
		if (!args[1] && !failed) {
			failed = true;
			throw new Error("cannot hand the shell back");
		}
	});
	return () => failed;
}

/** Queue a delivery that holds a TTSR reservation. Reads how often that reservation was released since. */
function queueHeldDelivery(session: AgentSession): () => number {
	const delivery: CustomMessage = {
		role: "custom",
		customType: "ttsr-injection",
		content: "a held rule",
		display: false,
		details: { rules: [], deliveryId: "held-delivery" },
		timestamp: Date.now(),
	};
	session.agent.followUp(delivery);
	const release = spyOn(TtsrCoordinator.prototype, "releaseDeferredReservationFromDetails");
	return () => release.mock.calls.filter(([details]) => JSON.stringify(details).includes("held-delivery")).length;
}

/** In the switch target's older compaction summary: in claude-sonnet-4-5's context of it, not in gpt-5.4's. */
const OLDER_SUMMARY = "summary one";

/**
 * Switch into a session whose last process stopped during a turn, while its saved model gpt-5.4 cools and the fallback
 * claude-sonnet-4-5 serves it. claude-sonnet-4-5 cannot replay the target's newest (OpenAI-native) compaction, so the
 * context that serves it holds the older compaction's summary, and the interrupted turn's abort goes after that context.
 */
async function switchIntoInterruptedTurnWhileTargetCools() {
	using dir = TempDir.createSync("@omp-commit-points-abort-route-");
	const gpt = "openai/gpt-5.4";
	const claude = "anthropic/claude-sonnet-4-5";
	const claudeModel = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!claudeModel) throw new Error("Expected the bundled model anthropic/claude-sonnet-4-5");
	registerFoldedCards();
	const undo = deterministic();
	const auth = await AuthStorage.create(":memory:");
	let live: AgentSession | undefined;
	try {
		auth.keys.setRuntime("openai", "openai-test-key");
		auth.keys.setRuntime("anthropic", "anthropic-test-key");
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const { file } = await generateEveryKindSession(dir.path(), { newest: "unreplayable" });
		const writer = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		writer.appendModelChange(gpt);
		writer.appendMessage(user("a turn the stopped process left open"));
		writer.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "sigterm",
			kind: "signal",
			recordedAt: new Date(Date.UTC(2026, 10, 2)).toISOString(),
		});
		await writer.close();
		undo();
		const reset = deterministic(REOPEN_IDS);
		try {
			const manager = SessionManager.create(dir.path(), dir.join("start"), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			manager.appendModelChange(claude);
			manager.appendMessage(user("the session the switch leaves"));
			await manager.ensureOnDisk();
			live = new AgentSession({
				agent: new Agent({ initialState: { model: claudeModel, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.fallbackChains": { [gpt]: [claude] },
				}),
				modelRegistry: registry,
			});
			// gpt-5.4 cools before the switch: claude-sonnet-4-5 serves the target.
			registry.suppressSelector(gpt, Date.now() + 60_000, "a sibling's cooldown");
			const switched = await outcomeOf(live.switchSession(file));
			await manager.flush();
			const managerContext = live.buildDisplaySessionContext(live.model).messages;
			return {
				switched,
				model: live.model?.id,
				olderSummaryLive: count(live.agent.state.messages, OLDER_SUMMARY) > 0,
				olderSummaryManager: count(managerContext, OLDER_SUMMARY) > 0,
				abortsLive: count(live.agent.state.messages, INTERRUPTED_TURN_ERROR),
				abortsOnDisk: count(await Bun.file(file).text(), INTERRUPTED_TURN_ERROR),
			};
		} finally {
			await live?.dispose();
			reset();
		}
	} finally {
		undo();
		auth.close();
		registerFoldedCards();
	}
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

	/** An anthropic model other than the session's and `other`. */
	function thirdModel(session: AgentSession, other: { id: string }) {
		const third = modelRegistry
			.getAll()
			.find(model => model.provider === "anthropic" && model.id !== session.model?.id && model.id !== other.id);
		if (!third) throw new Error("Expected a third anthropic model");
		return third;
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

	/** The report of {@link rewoundExploration}'s rewind call. */
	const REWIND_REPORT = "the exploration found what it looked for";

	/**
	 * A session whose agent explored past a checkpoint (A's root turn) into a reply (A's later turn) that called
	 * `rewind`, answered. `rewind` runs the turn boundary, which applies the rewind.
	 */
	async function rewoundExploration(tempDir: TempDir) {
		const boundary: {
			onTurnEnd?: (
				messages: AgentMessage[],
				signal?: AbortSignal,
				context?: AgentTurnEndContext,
			) => Promise<void> | void;
		} = {};
		const installTurnEnd = Agent.prototype.setOnTurnEnd;
		const capture = spyOn(Agent.prototype, "setOnTurnEnd").mockImplementationOnce(function (this: Agent, callback) {
			boundary.onTurnEnd = callback;
			installTurnEnd.call(this, callback);
		});
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
		const manager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		openManagers.push(manager);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			modelRegistry,
		});
		openSessions.push(session);
		capture.mockRestore();
		const onTurnEnd = boundary.onTurnEnd;
		if (!onTurnEnd) throw new Error("Expected the session's turn-boundary handler");
		const now = Date.now();
		const request: AgentMessage = { role: "user", content: A_ROOT, timestamp: now };
		const checkpointEntryId = manager.appendMessage(request);
		const reply: AssistantMessage = {
			...createAssistantMessage(A_LATER),
			content: [
				{ type: "text", text: A_LATER },
				{ type: "toolCall", id: "rewind-call", name: "rewind", arguments: { report: REWIND_REPORT } },
			],
			stopReason: "toolUse",
			timestamp: now + 1,
		};
		manager.appendMessage(reply);
		const rewound: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "rewind-call",
			toolName: "rewind",
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: REWIND_REPORT, rewound: true },
			isError: false,
			timestamp: now + 2,
		};
		manager.appendMessage(rewound);
		const messages: AgentMessage[] = [request, reply, rewound];
		session.agent.replaceMessages(messages);
		session.setCheckpointState({
			checkpointEntryId,
			checkpointMessageCount: 1,
			startedAt: new Date(now).toISOString(),
		});
		const rewind = () =>
			onTurnEnd(messages, undefined, { message: reply, toolResults: [rewound], willContinue: false });
		return { session, manager, rewind };
	}

	/** How many entries of `type` the manager's branch holds. */
	function onBranch(manager: SessionManager, type: string, customType?: string): number {
		return manager
			.getBranch()
			.filter(
				entry => entry.type === type && (customType === undefined || JSON.stringify(entry).includes(customType)),
			).length;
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

		// The reset inside the /new publish fails: "before" it changes anything, or "after-clear", once it emptied the
		// messages and the queues (a queue listener that throws). Either rejects, and the input queued for the session
		// stays queued with its reservations. "none" commits and releases them: a control that the release is seen.
		it.each(["before", "after-clear", "none"] as const)(
			"/new whose reset fails %s keeps the queued input and its reservations unless it commits",
			async fault => {
				using tempDir = TempDir.createSync("@omp-commit-points-new-queue-");
				const { a, session, manager } = await runA(tempDir);
				session.agent.followUp({ role: "user", content: C_TEXT, timestamp: Date.now() });
				const released = queueHeldDelivery(session);
				const reset = session.agent.reset.bind(session.agent);
				const clear = session.agent.clearAllQueues.bind(session.agent);
				let inReset = false;
				let thrown = false;
				spyOn(session.agent, "reset").mockImplementation(() => {
					if (fault === "before" && !thrown) {
						thrown = true;
						throw new Error("reset failed");
					}
					inReset = true;
					try {
						reset();
					} finally {
						inReset = false;
					}
				});
				spyOn(session.agent, "clearAllQueues").mockImplementation(() => {
					clear();
					if (fault === "after-clear" && inReset && !thrown) {
						thrown = true;
						throw new Error("a queue listener failed");
					}
				});

				const outcome = await outcomeOf(session.newSession());

				expect({
					outcome,
					onA: manager.getSessionFile() === a,
					live: marksIn(session.agent.state.messages),
					queued: marksIn(session.agent.peekFollowUpQueue()),
					held: count(session.agent.peekFollowUpQueue(), "held-delivery"),
					released: released(),
				}).toEqual(
					fault === "none"
						? { outcome: "ran: true", onA: false, live: [], queued: [], held: 0, released: 1 }
						: {
								outcome: fault === "before" ? "failed: reset failed" : "failed: a queue listener failed",
								onA: true,
								live: A_WHOLE,
								queued: [C_TEXT],
								held: 1,
								released: 0,
							},
				);
			},
		);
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

		it("a whole-session fork whose first binding observer throws at the move to the copy resolves there, runs the next observer, and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-fork-binding-");
			const { a, session, manager } = await runA(tempDir);
			const calls: string[] = [];
			session.onSessionBindingChanged(file => {
				if (file === a) return;
				calls.push("first");
				throw new Error("the first binding observer failed");
			});
			session.onSessionBindingChanged(file => {
				if (file !== a) calls.push("next");
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.fork(undefined, { failuresAfterCommit: failures }));

			expect({ outcome, onCopy: manager.getSessionFile() !== a, calls, failures: failures.messages }).toEqual({
				outcome: "ran: true",
				onCopy: true,
				calls: ["first", "next"],
				failures: [
					`Forked into session ${manager.getSessionId()}, but finishing the fork failed: the first binding observer failed`,
				],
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

		// Each cleanup step of the rollback runs on its own: the shell hand-back that fails does not keep the copy.
		it.each([
			{ name: "branch", run: (session: AgentSession) => session.branch(entryOf(session, A_LATER)) },
			{ name: "entry fork", run: (session: AgentSession) => session.fork(entryOf(session, A_ROOT)) },
			{ name: "/btw promotion", run: promoteBtw },
		])(
			"a $name whose memory reset fails and whose rollback's first shell hand-back fails still leaves no copy",
			async ({ run }) => {
				using tempDir = TempDir.createSync("@omp-commit-points-copy-cleanup-");
				const { a, session, manager } = await runA(tempDir);
				const listed = async () =>
					(await SessionManager.list(tempDir.path(), path.dirname(a), manager.getStorage())).map(info => info.id);
				const before = { listed: await listed(), journals: journalsIn(path.dirname(a)) };
				spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
					new Error("cannot reset memory"),
				);
				const handBackFailed = failFirstShellHandBack();

				const outcome = await outcomeOf(run(session));

				expect({
					outcome,
					handBackFailed: handBackFailed(),
					file: manager.getSessionFile(),
					listed: await listed(),
					journals: journalsIn(path.dirname(a)),
				}).toEqual({ outcome: "failed: cannot reset memory", handBackFailed: true, file: a, ...before });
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

		it("a switch whose session-change observer throws an error whose message has no string form resolves on B and reports it and the next observer's failure", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-unprintable-");
			const { b, session } = await runA(tempDir);
			session.registerSessionChangeCallback(() => {
				const error = new Error();
				Object.defineProperty(error, "message", { value: Object.create(null) });
				throw error;
			});
			session.registerSessionChangeCallback(fail("the next observer failed"));
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.switchSession(b, { failuresAfterCommit: failures }));
			const moved = `Switched to session ${session.sessionManager.getSessionId()}, but finishing the switch failed`;

			expect({ outcome, file: session.sessionFile, failures: [...failures.messages].sort() }).toEqual({
				outcome: "ran: true",
				file: b,
				failures: [`${moved}: [object Error]`, `${moved}: the next observer failed`],
			});
		});

		it("a switch that names its model, whose reconciler selects another after the adoption, keeps the reconciler's model live and last in B's journal", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-selection-");
			const { b, session } = await runA(tempDir);
			const named = otherModel(session);
			const selected = thirdModel(session, named);
			session.setSessionSwitchReconciler(async () => {
				if (session.sessionManager.getSessionFile() !== b) return;
				await session.setModel(selected);
			});

			const outcome = await outcomeOf(session.switchSession(b, { model: named }));
			await session.sessionManager.flush();
			const models = (await journalRecords(b)).modelChanges;

			expect({ outcome, live: session.requestedModel?.id, last: models.at(-1) }).toEqual({
				outcome: "ran: true",
				live: selected.id,
				last: `${selected.provider}/${selected.id}`,
			});
		});

		// If this regresses, a switch that names its model adopts it but leaves B's journal without its record (or with it
		// only where a resume does not read it), so B resumes on the model it named before the switch.
		it("a switch that names its model resumes with that model's role", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-role-");
			const { b, session } = await runA(tempDir);
			const named = otherModel(session);

			const outcome = await outcomeOf(session.switchSession(b, { model: named }));
			await session.sessionManager.flush();
			const disk = await SessionManager.open(b, tempDir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				const roles = await disk.withHistory(() => disk.getSessionModels());
				expect({ outcome, live: session.requestedModel?.id, resumed: roles.default }).toEqual({
					outcome: "ran: true",
					live: named.id,
					resumed: `${named.provider}/${named.id}`,
				});
			} finally {
				await disk.close();
			}
		});

		// If this regresses, a switch that names its model drops its own record of it once its reconciler selects a model
		// for another role: B's journal then names no default the switch chose, and B resumes on the default it had.
		it("a switch that names its model, whose reconciler selects a model for another role, resumes with the named model as its default", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-switch-other-role-");
			const { b, session } = await runA(tempDir);
			const named = otherModel(session);
			const selected = thirdModel(session, named);
			session.setSessionSwitchReconciler(async () => {
				if (session.sessionManager.getSessionFile() !== b) return;
				await session.setModel(selected, "smol");
			});

			const outcome = await outcomeOf(session.switchSession(b, { model: named }));
			await session.sessionManager.flush();
			const disk = await SessionManager.open(b, tempDir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				const roles = await disk.withHistory(() => disk.getSessionModels());
				expect({ outcome, live: session.requestedModel?.id, default: roles.default, smol: roles.smol }).toEqual({
					outcome: "ran: true",
					live: selected.id,
					default: `${named.provider}/${named.id}`,
					smol: `${selected.provider}/${selected.id}`,
				});
			} finally {
				await disk.close();
			}
		});

		it("a switch into an interrupted turn whose target's model cools serves the fallback with the fallback's context and the abort", async () => {
			expect(await switchIntoInterruptedTurnWhileTargetCools()).toEqual({
				switched: "ran: true",
				model: "claude-sonnet-4-5",
				olderSummaryLive: true,
				olderSummaryManager: true,
				abortsLive: 1,
				abortsOnDisk: 1,
			});
		}, 180_000);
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

		it("a reset that fails before it empties the messages rejects with the queued input and its reservations kept", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-clear-before-");
			const { session } = await runA(tempDir);
			session.agent.followUp({ role: "user", content: C_TEXT, timestamp: Date.now() });
			const released = queueHeldDelivery(session);
			spyOn(session.agent, "reset").mockImplementationOnce(fail("reset failed"));

			const outcome = await outcomeOf(session.resetSessionContext());

			expect({
				outcome,
				live: marksIn(session.agent.state.messages),
				queued: marksIn(session.agent.peekFollowUpQueue()),
				held: count(session.agent.peekFollowUpQueue(), "held-delivery"),
				released: released(),
			}).toEqual({ outcome: "failed: reset failed", live: A_WHOLE, queued: [C_TEXT], held: 1, released: 0 });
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

		it("refuses a send after a committed ask re-answer fails to build, then sends the saved answer", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-answer-recovery-");
			const { a, session, manager } = await runA(tempDir);
			const ask = await answeredAsk(manager);
			const build = manager.buildSessionContext.bind(manager);
			const error = "cannot build the saved ask re-answer";
			const fault = spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (JSON.stringify(manager.getEntry(manager.getLeafId() ?? ""))?.includes(NEW_ANSWER)) {
					throw new Error(error);
				}
				return build(options);
			});
			const notices = errorNotices(session);

			const result = await session.navigateTree(ask, {
				allowAskReopen: true,
				reanswerAskResult: { content: [{ type: "text", text: NEW_ANSWER }] },
			});
			await manager.flush();
			const { refusal, callsWhileFaulted, sent, requests } = await probePromptRecovery(session, () =>
				fault.mockRestore(),
			);

			expect(result.askReanswerCommitted).toBeTrue();
			expect(holds(a, NEW_ANSWER)).toBeTrue();
			expect(refusal).toMatch(/^failed: .*cannot build the saved ask re-answer/);
			expect(callsWhileFaulted).toBe(0);
			expect(sent).toBeTrue();
			expect(requests).toHaveLength(1);
			expect(count(requests[0], NEW_ANSWER)).toBe(1);
			expect(result.liveContextMatches).toBeFalse();
			expect(session.contextMatchesJournal).toBeTrue();
			expect(notices).toEqual([
				`Moved to another point of the session tree, but finishing the navigation failed: ${error}`,
			]);
		});

		it("refuses a send after a committed navigation fails to install, then sends from the landed branch", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-install-recovery-");
			const { session, manager } = await runA(tempDir);
			const notices = errorNotices(session);
			const target = entryOf(session, A_LATER);
			const error = "cannot install the landed branch";
			const fault = spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(fail(error));

			const result = await session.navigateTree(target);
			const installsDuringTransition = fault.mock.calls.length;
			const landed = marksIn(manager.buildSessionContext().messages);
			const { refusal, callsWhileFaulted, sent, requests } = await probePromptRecovery(session, () =>
				fault.mockRestore(),
			);

			expect(result.cancelled).toBeFalse();
			expect(result.editorText).toBe(A_LATER);
			expect(installsDuringTransition).toBe(2);
			expect(landed).toEqual([A_ROOT]);
			expect(refusal).toMatch(/^failed: .*cannot install the landed branch/);
			expect(callsWhileFaulted).toBe(0);
			expect(sent).toBeTrue();
			expect(requests).toHaveLength(1);
			expect(marksIn(requests[0])).toEqual([A_ROOT]);
			expect(result.liveContextMatches).toBeFalse();
			expect(session.contextMatchesJournal).toBeTrue();
			expect(notices).toEqual([
				`Moved to another point of the session tree, but finishing the navigation failed: ${error}`,
			]);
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

		/** Whether the manager's leaf is a branch summary: the summary a navigation's commit wrote. */
		function onSummary(manager: SessionManager): boolean {
			return manager.getEntry(manager.getLeafId() ?? "")?.type === "branch_summary";
		}
		const REBUILD_SUMMARY = "MARK_TREE_REBUILD_SUMMARY";
		const summarizing: ExtensionFactory = api =>
			api.on("session_before_tree", async () => ({ summary: { summary: REBUILD_SUMMARY } }));

		it("a navigation whose landed branch's context cannot be built rejects with the leaf, the journal and the agent where they were", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-prebuild-");
			const { a, session, manager } = await runA(tempDir);
			await manager.flush();
			const leafBefore = manager.getLeafId();
			const before = { leaf: leafBefore, entries: manager.getEntries().length, onDisk: fs.readFileSync(a, "utf8") };
			const build = manager.buildSessionContext.bind(manager);
			let thrown = 0;
			spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (manager.getLeafId() !== leafBefore) {
					thrown++;
					throw new Error("cannot build the landed branch's context");
				}
				return build(options);
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(
				session.navigateTree(entryOf(session, A_LATER), { failuresAfterCommit: failures }),
			);
			await manager.flush();

			expect({
				outcome,
				thrown: thrown > 0,
				leaf: manager.getLeafId(),
				entries: manager.getEntries().length,
				onDisk: fs.readFileSync(a, "utf8"),
				live: marksIn(session.agent.state.messages),
				failures: failures.messages,
			}).toEqual({
				outcome: "failed: cannot build the landed branch's context",
				thrown: true,
				...before,
				live: A_WHOLE,
				failures: [],
			});
		});

		// The build that fails runs after the commit, on the branch with the summary the commit wrote. The first build on
		// the landed branch runs before the commit, and a failure there rejects the navigation (above).
		it("a navigation whose first context build after the commit fails resolves with the agent on the manager's branch, and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-rebuild-");
			const { session, manager } = await runA(tempDir, { extensions: [summarizing] });
			const build = manager.buildSessionContext.bind(manager);
			let armed = true;
			spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (armed && onSummary(manager)) {
					armed = false;
					throw new Error("cannot build the branch's context");
				}
				return build(options);
			});
			const failures = new FailuresAfterCommit();

			// The later A turn goes back to the editor: the branch is A's root turn and the summary.
			const result = await session.navigateTree(entryOf(session, A_LATER), {
				summarize: true,
				failuresAfterCommit: failures,
			});

			expect({
				thrown: !armed,
				editor: result.editorText,
				live: marksIn(session.agent.state.messages),
				liveSummaries: count(session.agent.state.messages, REBUILD_SUMMARY),
				manager: marksIn(manager.buildSessionContext().messages),
				returned: marksIn(result.sessionContext?.messages),
				failures: failures.messages,
			}).toEqual({
				thrown: true,
				editor: A_LATER,
				live: [A_ROOT],
				liveSummaries: 1,
				manager: [A_ROOT],
				returned: [A_ROOT],
				failures: [
					"Moved to another point of the session tree, but finishing the navigation failed: cannot build the branch's context",
				],
			});
		});

		it("refuses a send after a committed branch summary fails to build, then sends the saved summary", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-tree-summary-recovery-");
			const { session, manager } = await runA(tempDir, { extensions: [summarizing] });
			const build = manager.buildSessionContext.bind(manager);
			const error = "cannot build the branch's context";
			const fault = spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (onSummary(manager)) throw new Error(error);
				return build(options);
			});
			const failures = new FailuresAfterCommit();

			const result = await session.navigateTree(entryOf(session, A_LATER), {
				summarize: true,
				failuresAfterCommit: failures,
			});
			const branch = build().messages;
			const { refusal, callsWhileFaulted, sent, requests } = await probePromptRecovery(session, () =>
				fault.mockRestore(),
			);

			expect(result.cancelled).toBeFalse();
			expect(marksIn(branch)).toEqual([A_ROOT]);
			expect(count(branch, REBUILD_SUMMARY)).toBe(1);
			expect(refusal).toMatch(/^failed: .*cannot build the branch's context/);
			expect(callsWhileFaulted).toBe(0);
			expect(sent).toBeTrue();
			expect(requests).toHaveLength(1);
			expect(count(requests[0], REBUILD_SUMMARY)).toBe(1);
			expect(result.liveContextMatches).toBeFalse();
			expect(session.contextMatchesJournal).toBeTrue();
			expect(failures.messages).toEqual([
				`Moved to another point of the session tree, but finishing the navigation failed: ${error}`,
			]);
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

		it("a move whose first binding observer throws at the destination resolves there, runs the next observer, and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-move-binding-");
			const { a, session, manager } = await runA(tempDir);
			const movedCwd = tempDir.join("moved-cwd");
			fs.mkdirSync(movedCwd, { recursive: true });
			const movedDir = tempDir.join("moved");
			const calls: string[] = [];
			session.onSessionBindingChanged(file => {
				if (file === a) return;
				calls.push("first");
				throw new Error("the first binding observer failed");
			});
			session.onSessionBindingChanged(file => {
				if (file !== a) calls.push("next");
			});
			const failures = new FailuresAfterCommit();

			const outcome = await outcomeOf(session.moveSession(movedCwd, movedDir, { failuresAfterCommit: failures }));

			expect({ outcome, file: manager.getSessionFile(), calls, failures: failures.messages }).toEqual({
				outcome: "ran: undefined",
				file: path.join(movedDir, path.basename(a)),
				calls: ["first", "next"],
				failures: [
					`Moved the session to ${path.resolve(movedCwd)}, but finishing the move failed: the first binding observer failed`,
				],
			});
		});
	});

	describe("a custom command's new session", () => {
		it("whose setup throws, on a session with no extension runner, resolves on the new session and reports the setup once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-command-setup-");
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected the bundled model anthropic/claude-sonnet-4-5");
			const manager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
			openManagers.push(manager);
			manager.appendMessage({ role: "user", content: A_ROOT, timestamp: Date.now() });
			let setupResult: unknown;
			const session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated(),
				modelRegistry,
				customCommands: [
					{
						path: "start-over.ts",
						resolvedPath: tempDir.join("start-over.ts"),
						source: "project",
						command: {
							name: "start-over",
							description: "Start a new session",
							execute: async (_args, ctx) => {
								setupResult = await outcomeOf(ctx.newSession({ setup: fail("setup refused") }));
								return "";
							},
						},
					},
				],
			});
			openSessions.push(session);
			const notices = errorNotices(session);
			const idBefore = manager.getSessionId();

			await session.prompt("/start-over");

			expect({ setupResult, moved: manager.getSessionId() !== idBefore, notices }).toEqual({
				setupResult: `ran: ${JSON.stringify({ cancelled: false })}`,
				moved: true,
				notices: [
					`Started new session ${manager.getSessionId()}, but finishing the new session failed: setup refused`,
				],
			});
		});
	});

	describe("checkpoint rewind", () => {
		it("a rewind whose report record fails after the commit resolves on the checkpoint's branch and reports it once", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-rewind-report-");
			const { session, manager, rewind } = await rewoundExploration(tempDir);
			const append = manager.appendCustomMessageEntry.bind(manager);
			spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
				if (args[0] === REWIND_REPORT_MESSAGE_TYPE) throw new Error("cannot record the rewind report");
				return append(...args);
			});
			const notices = errorNotices(session);

			const outcome = await outcomeOf(Promise.resolve(rewind()));

			expect({
				outcome,
				summaries: onBranch(manager, "branch_summary"),
				reports: onBranch(manager, "custom_message", REWIND_REPORT_MESSAGE_TYPE),
				live: marksIn(session.agent.state.messages),
				agrees:
					session.agent.state.messages.map(message => message.role).join() ===
					manager
						.buildSessionContext()
						.messages.map(message => message.role)
						.join(),
				checkpoint: session.getCheckpointState(),
				notices,
			}).toEqual({
				outcome: "ran: undefined",
				summaries: 1,
				reports: 0,
				live: [A_ROOT],
				agrees: true,
				checkpoint: undefined,
				notices: ["Rewound to the checkpoint, but finishing the rewind failed: cannot record the rewind report"],
			});
		});

		it("refuses a send after a committed rewind fails to build, then sends the saved report", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-rewind-recovery-");
			const { session, manager, rewind } = await rewoundExploration(tempDir);
			const build = manager.buildSessionContext.bind(manager);
			const error = "cannot build the saved rewind";
			const fault = spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (onBranch(manager, "custom_message", REWIND_REPORT_MESSAGE_TYPE)) throw new Error(error);
				return build(options);
			});
			const notices = errorNotices(session);

			await rewind();
			await manager.flush();
			const matchedAfterRewind = session.contextMatchesJournal;
			const reports = onBranch(manager, "custom_message", REWIND_REPORT_MESSAGE_TYPE);
			const { refusal, callsWhileFaulted, sent, requests } = await probePromptRecovery(session, () =>
				fault.mockRestore(),
			);

			expect(reports).toBe(1);
			expect(refusal).toMatch(/^failed: .*cannot build the saved rewind/);
			expect(callsWhileFaulted).toBe(0);
			expect(sent).toBeTrue();
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests[0])).toContain(REWIND_REPORT);
			expect(marksIn(requests[0])).toEqual([A_ROOT]);
			expect(matchedAfterRewind).toBeFalse();
			expect(session.contextMatchesJournal).toBeTrue();
			expect(notices).toEqual([`Rewound to the checkpoint, but finishing the rewind failed: ${error}`]);
		});

		it("a rewind whose checkpoint's context cannot be built rejects with nothing written and the exploration live, and a retry rewinds", async () => {
			using tempDir = TempDir.createSync("@omp-commit-points-rewind-build-");
			const { session, manager, rewind } = await rewoundExploration(tempDir);
			const leafBefore = manager.getLeafId();
			spyOn(session, "buildDisplaySessionContext").mockImplementationOnce(
				fail("cannot build the checkpoint's context"),
			);

			const outcome = await outcomeOf(Promise.resolve(rewind()));
			const afterFailure = {
				leaf: manager.getLeafId(),
				summaries: onBranch(manager, "branch_summary"),
				live: marksIn(session.agent.state.messages),
				checkpoint: session.getCheckpointState() !== undefined,
			};
			const retry = await outcomeOf(Promise.resolve(rewind()));

			expect({
				outcome,
				afterFailure,
				retry,
				summaries: onBranch(manager, "branch_summary"),
				live: marksIn(session.agent.state.messages),
			}).toEqual({
				outcome: "failed: cannot build the checkpoint's context",
				afterFailure: { leaf: leafBefore, summaries: 0, live: A_WHOLE, checkpoint: true },
				retry: "ran: undefined",
				summaries: 1,
				live: [A_ROOT],
			});
		});
	});
});
