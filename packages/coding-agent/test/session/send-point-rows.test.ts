/**
 * The session's send point (`session/provider-send.ts`): every provider request of a session carries the request
 * builder's ticket to the one place that sends it, which checks the ticket as the last step before the request
 * leaves, after the `/pause` gate and the provider's payload hook. A ticket binds the conversation it was built from:
 * a transition that commits after it (a `/tree` move, installed or not) refuses it, the caller builds once more from
 * the committed conversation, and a second refusal reaches the user with its cause.
 *
 * Each row drives a real session built as the SDK builds one (`createAgentSession`, its stream chain), whose
 * Anthropic requests reach a stubbed `fetch`, and moves the conversation while a request waits between its build and
 * the wire: at `/pause`, or inside the Anthropic payload hook.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn, vi } from "bun:test";
import * as path from "node:path";
// The SDK first, as the session runtime loads it.
import "@oh-my-pi/pi-coding-agent/sdk";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { imageGenTool } from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { streamedAnswer } from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { A_LATER, A_ROOT, A_WHOLE, bounded, C_TEXT, gate, marksIn, outcomeOf } from "../helpers/transition-journals";

// Each row runs a real session on real journal I/O and waits for the moves it makes.
setDefaultTimeout(30_000);

/** What each user turn of the journal says after its mark. */
const TASK = "fix the parser recovery bug in the tokenizer";
/** The failure a row injects into both context installs of a committed `/tree` move. */
const INSTALL_FAILURE = "cannot install the landed branch";

function bundled(provider: string, id: string): ai.Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

function reply(model: ai.Model, text: string): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** The entry of the user turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected an entry holding ${text}`);
	return entry.id;
}

/**
 * What each Anthropic request the stub answered carries beside its marks, in the order the stub answered them: the
 * Anthropic message thread it continues, if any, and how many messages it sends. Refilled by {@link stubAnthropic}.
 */
const sentShapes: { thread: unknown; messages: number }[] = [];

/** The marks of each Anthropic request `fetch` received, in order; each request's shape in {@link sentShapes}. */
function stubAnthropic(): string[][] {
	const sent: string[][] = [];
	sentShapes.length = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			if (!url.startsWith("https://api.anthropic.com/v1/messages")) throw new Error(`unexpected request: ${url}`);
			const text = requestBodyText(init) ?? "";
			sent.push(marksIn(text));
			let body: { thread?: unknown; messages?: unknown } = {};
			try {
				body = JSON.parse(text) as { thread?: unknown; messages?: unknown };
			} catch {
				// A body the stub cannot read counts as no message: a row that reads the shape fails on it.
			}
			sentShapes.push({ thread: body.thread, messages: Array.isArray(body.messages) ? body.messages.length : -1 });
			return streamedAnswer(
				sent.length,
				{ type: "text", text: "" },
				[{ type: "text_delta", text: "reply" }],
				"end_turn",
			);
		}),
	);
	return sent;
}

/**
 * Run `hook` inside the Anthropic payload hook of the first request `select` picks: the request is built and every
 * stream wrapper of the session ran; the transport's last step, which puts it on the wire, comes after. `settled`
 * resolves when that request's transport stream ends, sent or refused. Installed before the session is built, since a
 * stream chain may bind `streamSimple` when it is built.
 */
function inPayloadHook(
	select: (context: ai.Context, options: ai.SimpleStreamOptions | undefined) => boolean,
	hook: () => Promise<void>,
): { settled: Promise<void> } {
	const original = ai.streamSimple;
	const settled = Promise.withResolvers<void>();
	let used = false;
	spyOn(ai, "streamSimple").mockImplementation((model, context, options) => {
		if (used || !select(context, options)) return original(model, context, options);
		used = true;
		const stream = original(model, context, {
			...options,
			onPayload: async (payload, payloadModel, signal) => {
				const replaced = await options?.onPayload?.(payload, payloadModel, signal);
				await hook();
				return replaced;
			},
		});
		stream.result().then(
			() => settled.resolve(),
			() => settled.resolve(),
		);
		return stream;
	});
	return { settled: settled.promise };
}

/** Wait, in real time, until `done` holds, at most `ms`. */
async function until(done: () => boolean, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done() && Date.now() < deadline) await Bun.sleep(25);
}

describe("the send point checks each request's ticket as the last step before it leaves", () => {
	const openSessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		// A provider proxy moves first-party Anthropic requests onto `globalThis.fetch`, where the stub answers them.
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		__resetProxyCache();
	});

	afterEach(async () => {
		agentPauseGate.resume();
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await AgentLifecycleManager.global().dispose();
		if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
		else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
		__resetProxyCache();
	});

	/** A session built as the SDK builds one, on a journal with A's root turn and A's later turn, each answered. */
	async function openSession(
		tempDir: TempDir,
		options: { model?: ai.Model; settings?: Record<string, unknown> } = {},
	): Promise<AgentSession> {
		const model = options.model ?? bundled("anthropic", "claude-sonnet-4-5");
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		const source = authStorage.keys.source.bind(authStorage.keys);
		vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
			provider === "anthropic" ? source(provider, sourceOptions) : undefined,
		);
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		for (const mark of A_WHOLE) {
			manager.appendMessage({ role: "user", content: `${mark} ${TASK}`, timestamp: Date.now() });
			manager.appendMessage(reply(model, `I looked at ${mark} and the tokenizer state.`));
		}
		await manager.flush();
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			sessionManager: manager,
			model,
			settings: Settings.isolated({
				"retry.enabled": false,
				"todo.enabled": false,
				"compaction.enabled": false,
				"providers.cacheWarming": "off",
				...options.settings,
			}),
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
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return session;
	}

	/**
	 * `/tree` back to A's root turn: A's later turn goes back to the editor. With `fault`, both context installs fail
	 * after the move committed, and the live history keeps the later turn.
	 */
	async function moveToRootBranch(session: AgentSession, fault: boolean) {
		const install = fault
			? spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
					throw new Error(INSTALL_FAILURE);
				})
			: undefined;
		const result = await session.navigateTree(entryOf(session, A_LATER));
		install?.mockRestore();
		return {
			committed: !result.cancelled,
			journal: marksIn(session.sessionManager.buildSessionContext().messages),
		};
	}

	const MOVED = { committed: true, journal: [A_ROOT] };

	// Rows (a), (b) and (c): the side turn was built from A's whole branch; the move lands while it waits. Only the
	// landed branch may leave: the first send is refused, and the one rebuild sends the root branch.
	const SIDE_MOVES = [
		{ name: "no move (control)", move: undefined, at: "pause" },
		{ name: "a /tree whose install fails, while it waits at /pause", move: { fault: true }, at: "pause" },
		{ name: "a /tree whose install fails, inside the Anthropic payload hook", move: { fault: true }, at: "payload" },
		{ name: "a /tree that installs, while it waits at /pause", move: { fault: false }, at: "pause" },
	] as const;

	it.each([...SIDE_MOVES])("ephemeral: $name", async ({ move, at }) => {
		using tempDir = TempDir.createSync("@omp-send-point-side-");
		const reached = Promise.withResolvers<void>();
		const opened = Promise.withResolvers<void>();
		inPayloadHook(
			context => marksIn(context.messages).includes(A_LATER),
			async () => {
				if (at === "pause") agentPauseGate.pause();
				reached.resolve();
				if (at === "payload") await opened.promise;
			},
		);
		const session = await openSession(tempDir);
		const sent = stubAnthropic();
		const turn = outcomeOf(session.runEphemeralTurn({ promptText: "A side question" }));
		await Promise.race([reached.promise, turn]);
		const sentBefore = sent.length;
		const moved = move ? await moveToRootBranch(session, move.fault) : undefined;
		agentPauseGate.resume();
		opened.resolve();
		const outcome = await bounded(turn, 15_000);

		expect({ sentBefore, moved, outcome: outcome.slice(0, 4), sent }).toEqual({
			sentBefore: 0,
			moved: move ? MOVED : undefined,
			outcome: "ran:",
			sent: move ? [[A_ROOT]] : [[A_ROOT, A_LATER]],
		});
	});

	// Row (d): the rebuild is refused again (here every check reads a new branch selection): the side turn fails with
	// the refusal and its cause, and nothing is sent. The request is built twice, once and once more; a third build
	// fails the turn with its own error, so a rebuild with no bound fails the row at its second pass.
	it("ephemeral: a second refusal fails the side turn with its cause", async () => {
		using tempDir = TempDir.createSync("@omp-send-point-twice-");
		const session = await openSession(tempDir);
		const sent = stubAnthropic();
		let version = session.sessionManager.getBranchSelectionVersion();
		spyOn(session.sessionManager, "getBranchSelectionVersion").mockImplementation(() => ++version);
		let builds = 0;
		const buildSideRequestContext = session.agent.buildSideRequestContext.bind(session.agent);
		spyOn(session.agent, "buildSideRequestContext").mockImplementation((messages, options) => {
			builds++;
			if (builds > 2) throw new Error("the side request was built a third time");
			return buildSideRequestContext(messages, options);
		});

		const outcome = await bounded(outcomeOf(session.runEphemeralTurn({ promptText: "A side question" })), 8_000);

		expect({ outcome, builds, sent }).toEqual({
			outcome: expect.stringMatching(
				/^failed: Cannot send until the committed session context can be rebuilt: .*the session moved to another branch/,
			),
			builds: 2,
			sent: [],
		});
	});

	// Row (e): while `/new` holds the conversation it staged and has not published, the request builder issues no
	// ticket: a side turn started then fails with that cause, and nothing is sent. The row has deadlines of its own: the
	// side turn starts at most twice (once, and once more after a stale refusal), and a third start fails it with its
	// own error; the transition is bounded too. So a send point that rebuilds with no bound fails the row with that
	// message instead of hanging the file.
	it("ephemeral: no request is built while a new session is staged and unpublished", async () => {
		using tempDir = TempDir.createSync("@omp-send-point-staged-");
		const session = await openSession(tempDir);
		const sent = stubAnthropic();
		const manager = session.sessionManager as SessionManager;
		const newSession = manager.newSession.bind(manager);
		const applyPendingPrompt = session.applyPendingPrompt.bind(session);
		let sideStarts = 0;
		spyOn(session, "applyPendingPrompt").mockImplementation(async (reason: string) => {
			if (reason === "stored prompt ephemeral turn" && ++sideStarts > 2) {
				throw new Error(`the side turn started ${sideStarts} times: its rebuild after a refusal has no bound`);
			}
			return applyPendingPrompt(reason);
		});
		let staged: { outcome: string; sent: number } | undefined;
		spyOn(manager, "newSession").mockImplementation(async (...args: Parameters<typeof newSession>) => {
			const result = await newSession(...args);
			const side = outcomeOf(session.runEphemeralTurn({ promptText: "A side question while staged" }));
			staged = { outcome: await bounded(side, 3_000), sent: sent.length };
			return result;
		});

		const transition = await bounded(outcomeOf(session.newSession()), 15_000);

		expect({ staged, transition: transition.slice(0, 4) }).toEqual({
			staged: {
				outcome: expect.stringContaining("a session transition has staged a conversation it has not published yet"),
				sent: 0,
			},
			transition: "ran:",
		});
	});

	// Row (i): a transition only the generation tells. A `/tree` that installs commits while the side turn, built from
	// A's whole branch, waits at `/pause`, and the branch selection reads as it did (as a published switch keeps it; a
	// switch, though, also ends what runs, and the side turn checks its session itself). No install failed either: the
	// send refuses the ticket on the generation alone, and the one rebuild sends the root branch.
	it("ephemeral: a /tree whose branch selection reads unchanged, while the side turn waits at /pause", async () => {
		using tempDir = TempDir.createSync("@omp-send-point-generation-");
		const reached = Promise.withResolvers<void>();
		inPayloadHook(
			context => marksIn(context.messages).includes(A_LATER),
			async () => {
				agentPauseGate.pause();
				reached.resolve();
			},
		);
		const session = await openSession(tempDir);
		const sent = stubAnthropic();
		const turn = outcomeOf(session.runEphemeralTurn({ promptText: "A side question" }));
		await Promise.race([reached.promise, turn]);
		const branchVersion = session.sessionManager.getBranchSelectionVersion();
		spyOn(session.sessionManager, "getBranchSelectionVersion").mockReturnValue(branchVersion);
		const moved = await moveToRootBranch(session, false);
		agentPauseGate.resume();
		const outcome = await bounded(turn, 15_000);

		expect({ moved, outcome: outcome.slice(0, 4), sent }).toEqual({
			moved: MOVED,
			outcome: "ran:",
			sent: [[A_ROOT]],
		});
	});

	// Row (a) for a model call of the main loop: the call was built from A's whole branch and admitted (its
	// `model-call` ticket issued); a `/tree` whose install fails commits while it waits at `/pause`. Nothing of A's
	// later turn leaves: the send point refuses the ticket, and the prompt builds its request once more from the
	// branch the move landed on and sends that one, so the turn ends on its reply. The control sends A's whole branch
	// once, and its next prompt one request which continues the thread the first reply opened: with message threads
	// on that request carries only the new message, and with them off the whole conversation again.
	it.each([
		{ move: true, threads: true },
		{ move: false, threads: true },
		{ move: false, threads: false },
	])(
		"model-call: a /tree whose install fails at /pause (moved: $move, threads: $threads)",
		async ({ move, threads }) => {
			using tempDir = TempDir.createSync("@omp-send-point-main-pause-");
			const previousNoTitle = Bun.env.PI_NO_TITLE;
			const previousThreads = Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
			// No title request beside the turn's: every Anthropic request the stub sees is the main loop's.
			Bun.env.PI_NO_TITLE = "1";
			if (!threads) Bun.env.PI_ANTHROPIC_MESSAGE_THREADS = "0";
			try {
				const reached = Promise.withResolvers<void>();
				inPayloadHook(
					context => marksIn(context.messages).includes(C_TEXT),
					async () => {
						agentPauseGate.pause();
						reached.resolve();
					},
				);
				const session = await openSession(tempDir);
				const sent = stubAnthropic();
				const turn = outcomeOf(session.prompt(`${C_TEXT} next step`));
				await Promise.race([reached.promise, turn]);
				const sentBefore = sent.length;
				const moved = move ? await moveToRootBranch(session, true) : undefined;
				agentPauseGate.resume();
				const outcome = await bounded(turn, 15_000);
				const last = session.messages.at(-1);
				const cause = last?.role === "assistant" && last.stopReason === "error" ? last.errorMessage : outcome;
				const sentByFirst = [...sent];
				const next = await bounded(outcomeOf(session.prompt("Then the release notes")), 15_000);
				// What the next prompt's request carries: the thread it continues, how many messages it sends, and the
				// marks of those messages. The control's first reply opened the thread as `msg_1`.
				const shape = sentShapes.at(-1);
				const nextRequest = move ? undefined : { ...shape, marks: sent.at(-1) };

				expect({
					sentBefore,
					moved,
					cause,
					sentByFirst,
					next: next.slice(0, 4),
					sentByNext: sent.length - sentByFirst.length,
					nextRequest,
				}).toEqual({
					sentBefore: 0,
					moved: move ? MOVED : undefined,
					cause: expect.stringMatching(/^ran:/),
					sentByFirst: move ? [[A_ROOT, C_TEXT]] : [[A_ROOT, A_LATER, C_TEXT]],
					next: "ran:",
					sentByNext: 1,
					nextRequest: move
						? undefined
						: threads
							? { thread: { type: "continue", previous_message_id: "msg_1" }, messages: 1, marks: [] }
							: { thread: undefined, messages: 7, marks: [A_ROOT, A_LATER, C_TEXT] },
				});
			} finally {
				agentPauseGate.resume();
				if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
				else Bun.env.PI_NO_TITLE = previousNoTitle;
				if (previousThreads === undefined) delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
				else Bun.env.PI_ANTHROPIC_MESSAGE_THREADS = previousThreads;
			}
		},
	);

	// Row (h): a model call of the main loop refused at the send point (here every check reads a new branch selection,
	// so the request the prompt builds again is refused too) ends the turn with the refusal as its error, cause
	// included. Nothing of it is sent, and the next prompt sends.
	it("model-call: a call refused after its one rebuild ends the turn with its cause, and the next prompt sends", async () => {
		using tempDir = TempDir.createSync("@omp-send-point-main-");
		const previousNoTitle = Bun.env.PI_NO_TITLE;
		// No title request beside the turn's: every Anthropic request the stub sees is the main loop's.
		Bun.env.PI_NO_TITLE = "1";
		try {
			// The hook runs inside the session's own call: it reads the session the row opens below.
			const live: { session?: AgentSession } = {};
			let moved: { mockRestore(): void } | undefined;
			inPayloadHook(
				context => marksIn(context.messages).includes(C_TEXT),
				async () => {
					const manager = live.session?.sessionManager;
					if (!manager) return;
					// Every later check reads a new branch selection: the request the prompt builds again is refused too.
					let version = manager.getBranchSelectionVersion();
					moved = spyOn(manager, "getBranchSelectionVersion").mockImplementation(() => ++version);
				},
			);
			const session = await openSession(tempDir);
			live.session = session;
			const sent = stubAnthropic();

			const first = await bounded(outcomeOf(session.prompt(`${C_TEXT} next step`)), 15_000);
			const last = session.messages.at(-1);
			const cause = last?.role === "assistant" && last.stopReason === "error" ? last.errorMessage : first;
			const sentByFirst = [...sent];
			moved?.mockRestore();
			const second = await bounded(outcomeOf(session.prompt("Then the release notes")), 15_000);

			expect({
				moved: moved !== undefined,
				cause,
				sentByFirst,
				second: second.slice(0, 4),
				sentBySecond: sent.length - sentByFirst.length,
			}).toEqual({
				moved: true,
				cause: expect.stringContaining("the session moved to another branch"),
				sentByFirst: [],
				second: "ran:",
				sentBySecond: 1,
			});
		} finally {
			if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = previousNoTitle;
		}
	});

	// Row (f): the prompt-cache warmer's replay of the main loop's request, armed by that request as each one arms it,
	// is dropped when a `/tree` that installs commits while the replay sits in the Anthropic payload hook: it was built
	// from the conversation the move left. The control replays it.
	it.each([false, true])("cache-warm: a prompt's replay, then a /tree that installs (moved: %p)", async moved => {
		using tempDir = TempDir.createSync("@omp-send-point-warm-");
		const previousNoTitle = Bun.env.PI_NO_TITLE;
		// No title request beside the turn's: the stub sees the turn's request and the replay alone.
		Bun.env.PI_NO_TITLE = "1";
		try {
			const reached = Promise.withResolvers<string>();
			const opened = Promise.withResolvers<void>();
			// The warmer's replay asks for one output token; the main loop's request does not.
			const replay = inPayloadHook(
				(_context, options) => options?.maxTokens === 1,
				async () => {
					reached.resolve("reached");
					await opened.promise;
				},
			);
			// A 12 s lifetime: the first refresh is due 2 s after the turn's request is sent.
			// No reasoning: a replay of a request that asked for budget thinking is not sent.
			const model = {
				...bundled("anthropic", "claude-sonnet-4-5"),
				reasoning: false,
				promptCache: { short: 12 },
			} as ai.Model;
			const session = await openSession(tempDir, { model, settings: { "providers.cacheWarming": "idle" } });
			const sent = stubAnthropic();
			// A prefix worth keeping warm while the session sits idle: a refresh is expected to save over the minimum.
			spyOn(session, "lastPromptTokens").mockReturnValue(1_000_000);

			const turn = await bounded(outcomeOf(session.prompt("Then the release notes")), 15_000);
			const sentByTurn = sent.length;
			// The warmer's refresh runs on its own real timer; fake timers would stall the journal I/O the move runs on.
			// Bounded, so a refresh that never comes fails the row with the warmer's own reason.
			const reachedOrNot = await bounded(reached.promise, 8_000);
			const replayReached =
				reachedOrNot === "reached"
					? reachedOrNot
					: `${reachedOrNot}: ${JSON.stringify(session.cacheWarmingStatus)}`;
			const move = moved ? await moveToRootBranch(session, false) : undefined;
			opened.resolve();
			const settledWhen = replay.settled.then(() => "settled");
			const settled = await bounded(settledWhen, 8_000);
			const replayed = sent.slice(sentByTurn);

			expect({ turn: turn.slice(0, 4), sentByTurn, replayReached, move, settled, replayed }).toEqual({
				turn: "ran:",
				sentByTurn: 1,
				replayReached: "reached",
				move: moved ? MOVED : undefined,
				settled: "settled",
				replayed: moved ? [] : [[A_ROOT, A_LATER]],
			});
		} finally {
			if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = previousNoTitle;
		}
	});

	// Rows (g), rule 9: each guard whose removal no round-8 row could tell has a row here that fails without it.

	// Row (g1), the main loop's guard: a request built and admitted (its `model-call` ticket issued) waits in a hook of
	// its admission when a `/tree` commits. The send point refuses its ticket: nothing of A's later turn leaves, and
	// the prompt sends the branch the move landed on, built again. The control sends A's whole branch.
	it.each(["none", "installed", "install-failed"] as const)(
		"model-call: a /tree while an admitted request waits in its admission (%s)",
		async transition => {
			using tempDir = TempDir.createSync("@omp-send-point-foreground-");
			const previousNoTitle = Bun.env.PI_NO_TITLE;
			// No title request beside the turn's: every Anthropic request the stub sees is the main loop's.
			Bun.env.PI_NO_TITLE = "1";
			try {
				const session = await openSession(tempDir);
				const sent = stubAnthropic();
				const hold = gate();
				let builtFrom: string[] | undefined;
				const detach = session.agent.addBeforeModelCallHook(async (_signal, context) => {
					if (builtFrom !== undefined) return;
					builtFrom = marksIn(context.messages);
					await hold.pass();
				});
				const turn = outcomeOf(session.prompt("A foreground question"));
				await Promise.race([hold.reached, turn]);
				let moved: { committed: boolean; journal: string[] } | undefined;
				try {
					if (transition !== "none") moved = await moveToRootBranch(session, transition === "install-failed");
				} finally {
					hold.open();
				}
				const outcome = await bounded(turn, 15_000);
				detach();
				const last = session.messages.at(-1);
				const cause = last?.role === "assistant" && last.stopReason === "error" ? last.errorMessage : outcome;

				expect({ builtFrom, moved, cause, sent }).toEqual({
					builtFrom: A_WHOLE,
					moved: transition === "none" ? undefined : MOVED,
					cause: expect.stringMatching(/^ran:/),
					sent: transition === "none" ? [A_WHOLE] : [[A_ROOT]],
				});
			} finally {
				if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
				else Bun.env.PI_NO_TITLE = previousNoTitle;
			}
		},
	);

	// Row (g2), the branch summary's ticket: a `/tree` with a summary sends the summary request of the branch it leaves
	// under the request builder's `branch-summary` ticket. A summary request without it is refused at the send point,
	// and the move fails.
	it("branch-summary: a /tree with a summary sends the summary request of the branch it leaves", async () => {
		using tempDir = TempDir.createSync("@omp-send-point-branch-summary-");
		const session = await openSession(tempDir);
		const sent = stubAnthropic();

		const move = session.navigateTree(entryOf(session, A_LATER), { summarize: true });
		const moved = await bounded(outcomeOf(move), 15_000);

		expect({ moved: moved.slice(0, 4), sent }).toEqual({ moved: "ran:", sent: [[A_LATER]] });
	});

	// Row (g3), the warmer's last guard: a replay armed on the session's warmer past the session, with no ticket from
	// the request builder, is refused at the send point. Nothing is sent, and the warmer stops on the failed refresh.
	it("cache-warm: a replay armed past the session, with no ticket, sends nothing", async () => {
		using tempDir = TempDir.createSync("@omp-send-point-warm-direct-");
		const previousNoTitle = Bun.env.PI_NO_TITLE;
		// No title request beside the turn's: the stub sees the turn's request and the replay alone.
		Bun.env.PI_NO_TITLE = "1";
		try {
			// A 12 s lifetime: a refresh is due 2 s after its arm.
			// No reasoning: a replay of a request that asked for budget thinking is not sent.
			const model = {
				...bundled("anthropic", "claude-sonnet-4-5"),
				reasoning: false,
				promptCache: { short: 12 },
			} as ai.Model;
			const realStart = CacheWarmer.prototype.start;
			let warmer: CacheWarmer | undefined;
			// The session's warmer, as the turn's request arms it.
			spyOn(CacheWarmer.prototype, "start").mockImplementation(function (this: CacheWarmer, ...args) {
				warmer = this;
				return realStart.apply(this, args);
			});
			const session = await openSession(tempDir, { model, settings: { "providers.cacheWarming": "idle" } });
			const sent = stubAnthropic();
			// A prefix worth keeping warm.
			spyOn(session, "lastPromptTokens").mockReturnValue(100_000);
			const turn = await bounded(outcomeOf(session.prompt("Then the release notes")), 15_000);
			const sentByTurn = sent.length;

			// The turn's arm is replaced by one with the same request and its key, and no ticket.
			const context = { messages: convertToLlm([...session.messages]) };
			const options = { apiKey: "sk-ant-test", cacheRetention: "short" } as const;
			warmer?.start({ model, context, options }, () => undefined);
			await until(() => session.cacheWarmingStatus?.state === "inactive", 8_000);

			expect({
				turn: turn.slice(0, 4),
				sentByTurn,
				armed: warmer !== undefined,
				status: session.cacheWarmingStatus,
				replayed: sent.slice(sentByTurn),
			}).toEqual({
				turn: "ran:",
				sentByTurn: 1,
				armed: true,
				status: expect.objectContaining({ state: "inactive", reason: "refresh failed" }),
				replayed: [],
			});
		} finally {
			if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = previousNoTitle;
		}
	});

	// Mnemopi's remote fact extraction is a raw fetch on its own transport; the send point reads the session tree's
	// cost gate for it as for every other model call. A session at its cap sends nothing; the control under it sends once.
	it.each([0, 2])("Mnemopi remote fact extraction meets the session cost cap (spent %p)", async spent => {
		using temp = TempDir.createSync("@omp-remote-memory-budget-");
		const chat: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = new URL(String(input));
				if (url.hostname !== "memory.test" || url.pathname !== "/v1/chat/completions") {
					throw new Error(`unexpected request: ${url}`);
				}
				chat.push(requestBodyText(init) ?? "");
				return Response.json({ choices: [{ message: { content: '{"facts":["The parser uses a tokenizer"]}' } }] });
			}),
		);
		const session = await openSession(temp, {
			settings: {
				"autolearn.enabled": true,
				"memory.backend": "mnemopi",
				"mnemopi.scoping": "global",
				"mnemopi.dbPath": temp.join("memory.db"),
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "remote",
				"mnemopi.llmBaseUrl": "http://memory.test/v1",
				"mnemopi.llmApiKey": "fake",
				"mnemopi.llmModel": "review-model",
				"mnemopi.autoRetain": true,
				"mnemopi.retainEveryNTurns": 1,
				"mnemopi.proactiveLinking": false,
				"session.maxCost": 1,
			},
		});
		const state = getMnemopiSessionState(session);
		if (!state) throw new Error("Mnemopi didn't start in the SDK session");
		session.costGate.record(spent);
		expect(session.costGate.check()?.spent).toBe(spent === 2 ? 2 : undefined);

		await state.maybeRetainOnAgentEnd([]);
		await state.memory.flushExtractions();

		expect(chat.map(body => body.includes(TASK))).toEqual(spent === 2 ? [] : [true]);
	});

	// A tool's model call (here the image tool's generation) runs in the session's model-call scope, as the agent runs
	// every tool, and the send point reads the session tree's cost gate for it. At the cap nothing is sent; the control
	// under it sends once.
	it.each([0, 2])("a tool's model call meets the session cost cap (spent %p)", async spent => {
		using temp = TempDir.createSync("@omp-tool-budget-");
		const session = await openSession(temp, { settings: { "session.maxCost": 1 } });
		const image = buildModel({
			id: "budget-image",
			name: "deepinfra/budget-image",
			api: "openai-images",
			provider: "deepinfra",
			baseUrl: "https://deepinfra.example/v1",
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("deepinfra", "key-deepinfra");
		const registry = new ModelRegistry(authStorage, path.join(temp.path(), "tool-models.yml"));
		registry.getAvailable = (kind = "chat") => (kind === "all" || modelKind(image) === kind ? [image] : []);
		registry.getAll = () => [image];
		registry.find = (provider, modelId) => (provider === image.provider && modelId === image.id ? image : undefined);
		const posted: string[] = [];
		const fetchImpl: ai.FetchImpl = async input => {
			posted.push(String(input));
			return Response.json({
				data: [{ b64_json: Buffer.from("budget-image").toString("base64"), media_type: "image/png" }],
			});
		};
		const ctx: CustomToolContext = {
			fetch: fetchImpl,
			sessionManager: SessionManager.inMemory(temp.path()),
			modelRegistry: registry,
			model: undefined,
			settings: Settings.isolated({ modelRoles: { image: "deepinfra/budget-image" } }),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		session.costGate.record(spent);
		expect(session.costGate.check()?.spent).toBe(spent === 2 ? 2 : undefined);

		await ai
			.runInModelCallScope(session.agent.modelCallScope, () =>
				imageGenTool.execute("budget", { subject: "a lighthouse" }, undefined, ctx),
			)
			.catch(() => undefined);

		expect(posted.length).toBe(spent === 2 ? 0 : 1);
	});
});
