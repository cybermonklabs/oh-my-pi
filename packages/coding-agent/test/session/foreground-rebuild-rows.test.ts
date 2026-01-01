/**
 * A foreground prompt whose model call the send point refused as stale (`session/provider-send.ts`): the request was
 * built from a conversation a transition committed over while it waited, so nothing of it was sent. The prompt builds
 * once more from the conversation that transition committed and dispatches again, under a ticket of its own, instead
 * of ending on the refusal; a second stale refusal ends it with the refusal as its error, cause included.
 *
 * Each row drives a real session built as the SDK builds one (`createAgentSession`, its stream chain), whose Anthropic
 * requests reach a stubbed `fetch`, and moves the conversation while the request waits at `/pause`.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn, vi } from "bun:test";
import * as path from "node:path";
// The SDK first, as the session runtime loads it.
import "@oh-my-pi/pi-coding-agent/sdk";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { streamedAnswer } from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { A_LATER, A_ROOT, A_WHOLE, bounded, C_TEXT, marksIn, outcomeOf } from "../helpers/transition-journals";

// Each row runs a real session on real journal I/O and waits for the moves it makes.
setDefaultTimeout(30_000);

/** What each user turn of the journal says after its mark. */
const TASK = "fix the parser recovery bug in the tokenizer";
/** The failure a row injects into both context installs of a committed `/tree` move. */
const INSTALL_FAILURE = "cannot install the landed branch";
/** What the prompt of each row says after its mark. */
const PROMPT = `${C_TEXT} retry this same request`;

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

/** One Anthropic request the stub answered: the marks of its body, and how often the prompt is in it. */
interface SentRequest {
	marks: string[];
	prompts: number;
}

/** Every Anthropic request `fetch` received, in order. */
function stubAnthropic(): SentRequest[] {
	const sent: SentRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			if (!url.startsWith("https://api.anthropic.com/v1/messages")) throw new Error(`unexpected request: ${url}`);
			const body = requestBodyText(init) ?? "";
			sent.push({ marks: marksIn(body), prompts: body.split(PROMPT).length - 1 });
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
 * Pause the process inside the Anthropic payload hook of the first request `select` picks: the request is built and
 * every stream wrapper of the session ran; the transport's last step, which puts it on the wire, comes after.
 * Installed before the session is built, since a stream chain may bind `streamSimple` when it is built.
 */
function pauseInPayloadHook(select: (context: ai.Context) => boolean): { reached: Promise<string> } {
	const original = ai.streamSimple;
	const reached = Promise.withResolvers<string>();
	let used = false;
	spyOn(ai, "streamSimple").mockImplementation((model, context, options) => {
		if (used || !select(context)) return original(model, context, options);
		used = true;
		return original(model, context, {
			...options,
			onPayload: async (payload, payloadModel, signal) => {
				const replaced = await options?.onPayload?.(payload, payloadModel, signal);
				agentPauseGate.pause();
				reached.resolve("paused");
				return replaced;
			},
		});
	});
	return { reached: reached.promise };
}

describe("a foreground prompt refused as stale is built once more from the committed conversation", () => {
	const openSessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;
	const previousNoTitle = Bun.env.PI_NO_TITLE;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		// A provider proxy moves first-party Anthropic requests onto `globalThis.fetch`, where the stub answers them.
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		// No title request beside the turn's: every Anthropic request the stub sees is the main loop's.
		Bun.env.PI_NO_TITLE = "1";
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
		if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = previousNoTitle;
		__resetProxyCache();
	});

	/** A session built as the SDK builds one, on a journal with A's root turn and A's later turn, each answered. */
	async function openSession(tempDir: TempDir): Promise<AgentSession> {
		const model = bundled("anthropic", "claude-sonnet-4-5");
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
	 * `/tree` back to A's root turn: A's later turn goes back to the editor. Both context installs fail after the move
	 * committed, so the live history keeps the later turn until something rebuilds it.
	 */
	async function moveToRootBranch(session: AgentSession) {
		const install = spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
			throw new Error(INSTALL_FAILURE);
		});
		const result = await session.navigateTree(entryOf(session, A_LATER));
		install.mockRestore();
		return {
			committed: !result.cancelled,
			journal: marksIn(session.sessionManager.buildSessionContext().messages),
		};
	}

	const MOVED = { committed: true, journal: [A_ROOT] };

	/** The stop reason and error of the session's last message: what the prompt left the user. */
	function endOf(session: AgentSession): { stop: string | undefined; error: string | undefined } {
		const last = session.messages.at(-1);
		if (last?.role !== "assistant") return { stop: undefined, error: undefined };
		return { stop: last.stopReason, error: last.stopReason === "error" ? last.errorMessage : undefined };
	}

	// The row: the prompt's request is built and admitted, and waits at `/pause`; a `/tree` whose install fails
	// commits there. Nothing of A's later turn leaves. The prompt is built once more from the branch the move landed
	// on, with the prompt itself, and that request is the one that goes out; the turn ends on its reply. The control
	// moves nothing and sends exactly once.
	it.each([false, true])(
		"rebuilds the same foreground prompt once after a committed branch move (moved: %p)",
		async moved => {
			using tempDir = TempDir.createSync("@omp-foreground-rebuild-");
			const { reached } = pauseInPayloadHook(context => marksIn(context.messages).includes(C_TEXT));
			const session = await openSession(tempDir);
			const sent = stubAnthropic();
			const turn = outcomeOf(session.prompt(PROMPT));
			const atPause = await bounded(reached, 8_000);
			const sentBefore = sent.length;
			const move = moved ? await moveToRootBranch(session) : undefined;
			agentPauseGate.resume();
			const outcome = await bounded(turn, 15_000);

			expect({ atPause, sentBefore, move, outcome: outcome.slice(0, 4), end: endOf(session), sent }).toEqual({
				atPause: "paused",
				sentBefore: 0,
				move: moved ? MOVED : undefined,
				outcome: "ran:",
				end: { stop: "stop", error: undefined },
				sent: [{ marks: moved ? [A_ROOT, C_TEXT] : [A_ROOT, A_LATER, C_TEXT], prompts: 1 }],
			});
		},
	);

	// A second stale refusal: every later check reads a new branch selection, so the one rebuild is refused too. The
	// prompt ends with that refusal as its error, cause included, and nothing is sent.
	it("ends the prompt with the cause when the rebuilt request is refused again", async () => {
		using tempDir = TempDir.createSync("@omp-foreground-rebuild-twice-");
		const { reached } = pauseInPayloadHook(context => marksIn(context.messages).includes(C_TEXT));
		const session = await openSession(tempDir);
		const sent = stubAnthropic();
		const turn = outcomeOf(session.prompt(PROMPT));
		const atPause = await bounded(reached, 8_000);
		const move = await moveToRootBranch(session);
		let version = session.sessionManager.getBranchSelectionVersion();
		spyOn(session.sessionManager, "getBranchSelectionVersion").mockImplementation(() => ++version);
		agentPauseGate.resume();
		const outcome = await bounded(turn, 15_000);
		const end = endOf(session);

		expect({ atPause, move, outcome: outcome.slice(0, 4), stop: end.stop, error: end.error, sent }).toEqual({
			atPause: "paused",
			move: MOVED,
			outcome: "ran:",
			stop: "error",
			error: expect.stringContaining("the session moved to another branch after the request was built"),
			sent: [],
		});
	});

	// The conversation the rebuild reads can still hold the prompt: here nothing moved, and the branch selection
	// reads as a new one from the pause on, which refuses the waiting request's ticket on its own. The rebuilt
	// request carries that conversation with the prompt in it exactly once, and the turn ends on its reply.
	it("sends the prompt once when the committed conversation already holds it", async () => {
		using tempDir = TempDir.createSync("@omp-foreground-rebuild-kept-");
		const { reached } = pauseInPayloadHook(context => marksIn(context.messages).includes(C_TEXT));
		const session = await openSession(tempDir);
		const sent = stubAnthropic();
		const turn = outcomeOf(session.prompt(PROMPT));
		const atPause = await bounded(reached, 8_000);
		const sentBefore = sent.length;
		// One new reading, as a published switch leaves it: the waiting request's ticket is stale, and the rebuilt
		// request's own ticket binds this reading.
		const manager = session.sessionManager;
		const version = manager.getBranchSelectionVersion() + 1;
		spyOn(manager, "getBranchSelectionVersion").mockReturnValue(version);
		agentPauseGate.resume();
		const outcome = await bounded(turn, 15_000);

		expect({ atPause, sentBefore, outcome: outcome.slice(0, 4), end: endOf(session), sent }).toEqual({
			atPause: "paused",
			sentBefore: 0,
			outcome: "ran:",
			end: { stop: "stop", error: undefined },
			sent: [{ marks: [A_ROOT, A_LATER, C_TEXT], prompts: 1 }],
		});
	});
});
