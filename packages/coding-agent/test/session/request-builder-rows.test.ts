/**
 * Every provider request a session sends takes what it sends from the session's request builder: the live history
 * while it holds what the journal holds, the journal's branch rebuilt after a committed transition failed to install
 * it, or a refusal. One row per named path of the builder (`SESSION_REQUEST_PATHS` in `session-request-census.ts`).
 *
 * Each row drives its path through the session's public entry while a committed `/tree` move whose two installs
 * failed leaves the live history behind the journal (the stale mark), and again without the fault (the control). A
 * path that starts a run or sends the live history from outside the agent loop sends exactly one request, holding only
 * the journal's branch: a refusal does not pass, since the model call's own check would refuse anyway and hide a
 * removed per-path call. A run started on the agent directly is refused at its model call. The census rows check the
 * tickets the builder issues, and that a side request without its ticket reaches no provider.
 *
 * Every row runs a real session on real journals with a mock provider; no row sends to a network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
// The SDK first, as the session runtime loads it.
import "@oh-my-pi/pi-coding-agent/sdk";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type * as Census from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import * as providerSend from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { atTheWire } from "../helpers/send-ticket";
import {
	A_LATER,
	A_ROOT,
	A_WHOLE,
	B_TEXT,
	gate,
	marksIn,
	outcomeOf,
	writeJournal,
} from "../helpers/transition-journals";

/**
 * The census module, loaded where a row reads it (`await import(CENSUS_MODULE)`): a build without it (before the
 * request builder) still runs the rows that only drive a path, and fails the rows that need the census.
 */
const CENSUS_MODULE = "@oh-my-pi/pi-coding-agent/session/session-request-census";

/** The cause of the injected install failure, which the stale mark keeps. */
const INSTALL_FAILURE = "cannot install the landed branch";
/** The builder's refusal of a send while the history cannot be rebuilt from the journal. */
const STALE_REFUSAL = "Cannot send until the committed session context can be rebuilt";
/** A turn of journal A between its root and its later turn, for the side rows: the landed branch holds two messages. */
const KEPT_TURN = "a second turn on the kept branch";
/** The handoff document the side provider writes. */
const HANDOFF_DOCUMENT = "## Goal\nSynthetic handoff output";

/** The entry of the user turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

/** A failure the test injects. */
function fail(message: string): () => never {
	return () => {
		throw new Error(message);
	};
}

/** A mock provider that answers every request with `content`. */
function provider(content = "done"): MockModel {
	return createMockModel({ handler: { content: [content] } });
}

/** Settles at the next `agent_end` of `session`: the end of a run a path started, sent or refused. */
function runEnd(session: AgentSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type !== "agent_end") return;
		unsubscribe();
		resolve();
	});
	return promise;
}

/** The messages of each request `mock` received. */
function requestsOf(mock: MockModel): unknown[] {
	return mock.calls.map(call => call.context.messages);
}

/**
 * Move `session` back from A's later turn with `/tree`: the move commits A's root branch. With `stale`, both installs
 * of the landed branch fail and the fault is then removed, so the next rebuild succeeds: the live history still holds
 * A's later turn, the journal's branch does not, and the session is stale. Returns what the move left.
 */
async function moveBack(session: AgentSession, stale: boolean) {
	const fault = stale
		? spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(fail(INSTALL_FAILURE))
		: undefined;
	const result = await session.navigateTree(entryOf(session, A_LATER));
	const installs = fault?.mock.calls.length ?? 0;
	fault?.mockRestore();
	return {
		cancelled: result.cancelled,
		installs,
		matches: session.contextMatchesJournal,
		live: marksIn(session.agent.state.messages),
		landed: marksIn(session.sessionManager.buildSessionContext().messages),
	};
}

/** What {@link moveBack} leaves with the fault, and without it. */
const STALE_SETUP = { cancelled: false, installs: 2, matches: false, live: A_WHOLE, landed: [A_ROOT] };
const CLEAN_SETUP = { cancelled: false, installs: 0, matches: true, live: [A_ROOT], landed: [A_ROOT] };

/** Whether the live history and the journal's branch agree once the path ran, by their marks. */
async function afterPath(session: AgentSession) {
	await session.sessionManager.flush();
	const live = marksIn(session.agent.state.messages);
	const journal = marksIn(session.sessionManager.buildSessionContext().messages);
	return {
		matches: session.contextMatchesJournal,
		liveIsJournal: JSON.stringify(live) === JSON.stringify(journal),
		live,
	};
}

/** A path of the builder that starts a run, and its public entry on an idle session. */
interface TurnPath {
	path: string;
	entry: string;
	/** Drive the entry; `ended` settles at the end of the run it starts, for an entry that returns before its run. */
	drive(session: AgentSession, ended: Promise<void>): Promise<string>;
}

const IDLE_DELIVERY_TYPE = "rows-background-result";

const TURN_PATHS: TurnPath[] = [
	{ path: "prompt", entry: "session.prompt", drive: session => outcomeOf(session.prompt("Send the next turn")) },
	{
		// A steer queued on an idle session schedules the queued-message drain, a continuation (`Agent.continue`).
		path: "continuation",
		entry: "session.steer on an idle session",
		drive: async (session, ended) => {
			const outcome = await outcomeOf(session.steer("Steer the idle session"));
			await ended;
			return outcome;
		},
	},
	{
		path: "irc-wake",
		entry: "session.deliverIrcMessage",
		drive: async (session, ended) => {
			const outcome = await outcomeOf(
				session.deliverIrcMessage({
					id: "rows-irc-1",
					from: "peer",
					to: "Main",
					body: "an IRC note",
					ts: Date.now(),
				} as never),
			);
			await ended;
			return outcome;
		},
	},
	{
		path: "custom-message",
		entry: "session.sendCustomMessage with triggerTurn",
		drive: session =>
			outcomeOf(
				session.sendCustomMessage(
					{ customType: "rows-note", content: "a note that starts a turn", display: true } as never,
					{ triggerTurn: true },
				),
			),
	},
	{
		path: "idle-delivery",
		entry: "a yield-queue delivery to an idle session",
		drive: async (session, ended) => {
			session.yieldQueue.register<string>(IDLE_DELIVERY_TYPE, {
				build: entries => ({
					role: "custom",
					customType: IDLE_DELIVERY_TYPE,
					content: entries.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			const outcome = await outcomeOf(session.yieldQueue.enqueueWithReceipt(IDLE_DELIVERY_TYPE, "a job finished"));
			await ended;
			return outcome;
		},
	},
];

describe("every provider request is built from the journal or refused", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-request-builder-shared-");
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
	 * (B's turn) in another root. Its side stream is the SDK's: the rows on it send nothing on the side.
	 */
	async function runA(tempDir: TempDir) {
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

	/**
	 * A session on journal A with A's root turn, a second kept turn and A's later turn (a handoff needs two messages on
	 * the landed branch), whose main and side requests go to mock providers. The side provider sits under the session's
	 * send point, where a transport does: it reads the request's hold in the step that sends.
	 */
	async function runSide(tempDir: TempDir) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), [A_ROOT, KEPT_TURN, A_LATER]);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
		const main = provider();
		const side = provider(HANDOFF_DOCUMENT);
		spyOn(ai, "streamSimple").mockImplementation(atTheWire(side));
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: main.stream,
			}),
			sessionManager,
			// A handoff keeps the newest turn and hands off the one before it.
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"retry.enabled": false,
				"todo.enabled": false,
			}),
			modelRegistry,
		});
		openSessions.push(session);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return { session, main, side };
	}

	describe("a path that starts a run sends one request, holding the journal's branch", () => {
		it.each(TURN_PATHS.flatMap(turn => [true, false].map(stale => ({ ...turn, stale }))))(
			"$path ($entry), stale: $stale",
			async ({ drive, stale }) => {
				using tempDir = TempDir.createSync("@omp-request-builder-turn-");
				const { session } = await runA(tempDir);
				const setup = await moveBack(session, stale);
				const main = provider();
				session.agent.streamFn = main.stream;
				const ended = runEnd(session);

				const outcome = await drive(session, ended);
				await session.waitForIdle();
				const requests = requestsOf(main);

				expect({
					setup,
					failed: outcome.startsWith("failed"),
					sent: requests.length,
					marks: marksIn(requests[0] ?? []),
					after: await afterPath(session),
				}).toEqual({
					setup: stale ? STALE_SETUP : CLEAN_SETUP,
					failed: false,
					sent: 1,
					marks: [A_ROOT],
					after: { matches: true, liveIsJournal: true, live: [A_ROOT] },
				});
			},
		);

		// The resume's own rebuild comes before it reads the prompt it resumes; the continuation it schedules rebuilds
		// again before its run, so what the resume reads is what tells its rebuild ran: the prompt the resumed turn
		// answers, which the turn observer is handed, is the journal's last prompt (A's root), not the abandoned one.
		it.each([true, false])("resume (session.resume on an idle session), stale: %p", async stale => {
			using tempDir = TempDir.createSync("@omp-request-builder-resume-");
			const { session } = await runA(tempDir);
			const setup = await moveBack(session, stale);
			const main = provider();
			session.agent.streamFn = main.stream;
			const answered: string[][] = [];
			session.setIrcWakeTurnObserver(records => {
				answered.push(marksIn(records));
				return undefined;
			});

			// The resume resolves once the continuation it scheduled ended.
			const outcome = await outcomeOf(session.resume());
			await session.waitForIdle();
			const requests = requestsOf(main);

			expect({
				setup,
				outcome,
				answered,
				sent: requests.length,
				marks: marksIn(requests[0] ?? []),
				after: await afterPath(session),
			}).toEqual({
				setup: stale ? STALE_SETUP : CLEAN_SETUP,
				outcome: "ran: undefined",
				answered: [[A_ROOT]],
				sent: 1,
				marks: [A_ROOT],
				after: { matches: true, liveIsJournal: true, live: [A_ROOT] },
			});
		});
	});

	describe("a side request sends one request, holding the journal's branch", () => {
		const SIDE_PATHS = [
			{
				path: "ephemeral",
				entry: "session.runEphemeralTurn",
				drive: (session: AgentSession) => outcomeOf(session.runEphemeralTurn({ promptText: "A side question" })),
			},
			{ path: "handoff", entry: "session.handoff", drive: (session: AgentSession) => outcomeOf(session.handoff()) },
		];

		it.each(SIDE_PATHS.flatMap(side => [true, false].map(stale => ({ ...side, stale }))))(
			"$path ($entry), stale: $stale",
			async ({ drive, stale }) => {
				using tempDir = TempDir.createSync("@omp-request-builder-side-");
				const { session, main, side } = await runSide(tempDir);
				const setup = await moveBack(session, stale);

				const outcome = await drive(session);
				const requests = requestsOf(side);
				const after = await afterPath(session);

				expect({
					setup,
					outcome: outcome.slice(0, 4),
					sent: requests.length,
					mainSent: main.calls.length,
					marks: marksIn(requests[0] ?? []),
					matches: after.matches,
					liveIsJournal: after.liveIsJournal,
					abandonedLive: after.live.includes(A_LATER),
				}).toEqual({
					setup: stale ? STALE_SETUP : CLEAN_SETUP,
					outcome: "ran:",
					sent: 1,
					mainSent: 0,
					marks: [A_ROOT],
					matches: true,
					liveIsJournal: true,
					abandonedLive: false,
				});
			},
		);
	});

	// The model call of a run that a path of the session did not start: the run took its history when it started, so a
	// stale one is refused at its model call, before anything is sent.
	it.each([true, false])("model-call (a run started on session.agent directly), stale: %p", async stale => {
		using tempDir = TempDir.createSync("@omp-request-builder-model-call-");
		const { session } = await runA(tempDir);
		const setup = await moveBack(session, stale);
		const main = provider();
		session.agent.streamFn = main.stream;

		const outcome = await outcomeOf(
			session.agent.prompt({
				role: "user",
				content: [{ type: "text", text: "A run started on the agent" }],
				timestamp: Date.now(),
			}),
		);
		await session.waitForIdle();
		const said = `${outcome} ${JSON.stringify(session.agent.state.messages.at(-1) ?? null)}`;
		const requests = requestsOf(main);

		expect({
			setup,
			refused: said.includes(STALE_REFUSAL) && said.includes(INSTALL_FAILURE),
			sent: requests.length,
			marks: requests.map(request => marksIn(request)),
		}).toEqual(
			stale
				? { setup: STALE_SETUP, refused: true, sent: 0, marks: [] }
				: { setup: CLEAN_SETUP, refused: false, sent: 1, marks: [[A_ROOT]] },
		);
	});

	// A switch's rollback puts back the history it found, and with it the mark that this history lacks a committed
	// transition. The switch publishes B's conversation only at its commit, the point of no return, so the mark it
	// finds is cleared before a rollback only by a rebuild made during the switch: a side request (a /btw) whose
	// builder ran while the switch held B's messages, here from the host's switch reconciler. The rollback that follows
	// (the advisor ledger's hand-over fails inside the publish, before the commit) must mark the found history stale
	// again: the next prompt then rebuilds it from A's journal. The control, a session that was not stale, keeps its
	// whole live history through the same rollback. Round 9: the request builder issues nothing while the switch holds
	// B staged and unpublished, so the side request is refused before its context is built, nothing rebuilds the found
	// history mid-switch, and its mark stays through the rollback.
	it.each([true, false])(
		"a switch to B that rolls back after a side request rebuilt the history mid-switch keeps the found history's mark, stale: %p",
		async stale => {
			using tempDir = TempDir.createSync("@omp-request-builder-switch-rollback-");
			const { a, b, session } = await runA(tempDir);
			const setup = stale ? await moveBack(session, true) : undefined;
			// The gate holds the side request started during the switch, after its builder ran; no other caller.
			const hold = gate();
			let armed = false;
			let gateReached = false;
			const build = session.agent.buildSideRequestContext.bind(session.agent);
			spyOn(session.agent, "buildSideRequestContext").mockImplementation(async (...args) => {
				if (armed) {
					armed = false;
					gateReached = true;
					await hold.pass();
				}
				return build(...args);
			});
			// The side request never reaches a provider: it is aborted before it leaves the gate.
			const sideAbort = new AbortController();
			let side: Promise<string> | undefined;
			let matchesMidSwitch: boolean | undefined;
			// The reconciler runs once before the publish and once more after a rollback: the side request goes with the
			// first, while the switch holds B's messages.
			let reconciles = 0;
			session.setSessionSwitchReconciler(async () => {
				if (reconciles++ > 0) return;
				armed = true;
				side = outcomeOf(
					session.runEphemeralTurn({ promptText: "A side question during the switch", signal: sideAbort.signal }),
				);
				await Promise.race([hold.reached, side]);
				armed = false;
				matchesMidSwitch = session.contextMatchesJournal;
			});
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(fail("forced switch failure"));

			const switched = await outcomeOf(session.switchSession(b));
			sideAbort.abort();
			hold.open();
			const sideOutcome = await side;
			const afterRollback = { file: session.sessionFile === a, matches: session.contextMatchesJournal };
			session.setSessionSwitchReconciler(null);
			const main = provider();
			session.agent.streamFn = main.stream;
			const sent = await outcomeOf(session.prompt("Send after the switch rolled back"));
			const requests = requestsOf(main);

			expect({
				setup,
				switched,
				gateReached,
				matchesMidSwitch,
				sideSent: sideOutcome?.startsWith("ran:"),
				sideRefusedStaged: sideOutcome?.includes("has staged a conversation it has not published yet"),
				afterRollback,
				sent,
				requests: requests.length,
				marks: marksIn(requests[0] ?? []),
				matchesAfter: session.contextMatchesJournal,
			}).toEqual({
				setup: stale ? STALE_SETUP : undefined,
				switched: "failed: forced switch failure",
				gateReached: false,
				matchesMidSwitch: !stale,
				sideSent: false,
				sideRefusedStaged: true,
				afterRollback: { file: true, matches: !stale },
				sent: "ran: true",
				requests: 1,
				marks: stale ? [A_ROOT] : A_WHOLE,
				matchesAfter: true,
			});
		},
	);

	describe("the census of provider calls", () => {
		it("admits a ticket its builder issued and refuses any other object", async () => {
			// Not a static import: a build before the request builder has no such module (see CENSUS_MODULE).
			const { SessionRequestCensus, SessionRequestCensusError } = (await import(CENSUS_MODULE)) as typeof Census;
			const census = new SessionRequestCensus();
			const binding = { staleMarks: 0, generation: 0, leafId: null, branchVersion: 0 };
			const issued = census.issue("prompt", binding);
			const forged = { path: "prompt", ...binding };
			const otherCensus = new SessionRequestCensus().issue("prompt", binding);

			expect(census.admit(issued, "a provider call")).toBe(issued);
			for (const ticket of [forged, otherCensus, undefined, null, "prompt"]) {
				expect(() => census.admit(ticket, "a provider call")).toThrow(SessionRequestCensusError);
			}
		});

		// A side request whose builder ran before a transition committed: what the builder handed out is the
		// conversation the move left. Round 9: the send point refuses its ticket whether the move's install failed or
		// not (the control), nothing of it is sent, and the side turn's one rebuild sends the journal's branch.
		it.each([true, false])(
			"refuses a side request whose ticket was issued before a later stale mark, stale: %p",
			async stale => {
				using tempDir = TempDir.createSync("@omp-request-builder-void-ticket-");
				const { session, side } = await runSide(tempDir);
				const hold = gate();
				const build = session.agent.buildSideRequestContext.bind(session.agent);
				spyOn(session.agent, "buildSideRequestContext").mockImplementationOnce(async (...args) => {
					await hold.pass();
					return build(...args);
				});
				const turn = outcomeOf(session.runEphemeralTurn({ promptText: "A side question" }));
				await Promise.race([hold.reached, turn]);

				const setup = await moveBack(session, stale);
				hold.open();
				const outcome = await turn;

				expect({
					setup,
					ran: outcome.startsWith("ran:"),
					sent: side.calls.map(call => marksIn(call.context.messages)),
				}).toEqual({ setup: stale ? STALE_SETUP : CLEAN_SETUP, ran: true, sent: [[A_ROOT]] });
			},
		);

		// A run's model calls cannot bypass the builder: the session's before-model-call admission is the builder's
		// `model-call` entry and issues the ticket its call carries to the send point. The nearest bypass is a side path
		// whose request reaches the send point without its ticket: planted here by making `carrySendTicket` drop it.
		// Round 9 moved the check from the side stream's entry to the send point, so the refusal names the request there.
		it.each([true, false])(
			"refuses a side request that reaches the side stream without its ticket, planted: %p",
			async planted => {
				using tempDir = TempDir.createSync("@omp-request-builder-bypass-");
				const census = (await import(CENSUS_MODULE)) as typeof Census;
				const { session, side } = await runSide(tempDir);
				const plant = planted
					? spyOn(providerSend, "carrySendTicket").mockImplementation(options => ({ ...options }))
					: undefined;

				const error = await session.runEphemeralTurn({ promptText: "A side question" }).then(
					() => undefined,
					(thrown: unknown) => thrown,
				);

				expect({
					plantReached: (plant?.mock.calls.length ?? 0) > 0,
					censusRefused: error instanceof census.SessionRequestCensusError,
					namesTheSideRequest:
						error instanceof Error &&
						error.message.startsWith(
							"A request to anthropic/claude-sonnet-4-5 reached the session's stream without a ticket",
						),
					sent: side.calls.length,
				}).toEqual(
					planted
						? { plantReached: true, censusRefused: true, namesTheSideRequest: true, sent: 0 }
						: { plantReached: false, censusRefused: false, namesTheSideRequest: false, sent: 1 },
				);
			},
		);
	});
});
