/**
 * An extension command's `ctx.navigateTree` answers the queued Bash result its navigation's flush lost as the branch
 * summary was aborted, with the command and the append's error, through the command context print and RPC mode
 * install (`initializeExtensions`) and the one ACP installs; the person also gets an error notice naming it, and an
 * ACP client is sent that notice. A navigation without a summary whose session_before_tree hook's answer lands the
 * abort is cancelled, not committed. The session, its Bash queue, a real extension runner, each mode's command
 * context and the ACP agent are real; only the append's failure, the moment of the abort and the client's connection
 * are injected.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "./utilities";

const COMMAND = "first Bash command";
const ERROR = "the append failed before writing";

let authStorage: AuthStorage;
const cleanups: (() => Promise<void> | void)[] = [];

beforeAll(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(() => {
	authStorage?.close();
});

/** What happens as the navigation's flush appends the first of two queued Bash results. */
type FirstAppend = "the abort lands and the append fails before writing" | "the abort lands";

/**
 * A session over a real extension runner whose `/lost-bash-navigate` command calls `ctx.navigateTree` to the session's
 * second entry with a summary and keeps what it answers, and two queued Bash results.
 */
async function sessionWithANavigatingCommand() {
	const tempDir = TempDir.createSync("@pi-lost-bash-extension-");
	cleanups.push(() => tempDir.removeSync());
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const modelRegistry = new ModelRegistry(authStorage);
	const runtime = new ExtensionRuntime();
	const outcomes: unknown[] = [];
	let target = "";
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.registerCommand("lost-bash-navigate", {
				description: "navigate to the target with a summary and keep the answer",
				handler: async (_args, ctx) => {
					outcomes.push(await ctx.navigateTree(target, { summarize: true }));
				},
			});
		},
		tempDir.path(),
		new EventBus(),
		runtime,
		"navigates-the-tree",
	);
	const runner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: () => {
				throw new Error("this test must not call a model");
			},
		}),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		extensionRunner: runner,
	});
	cleanups.push(() => session.dispose());
	sessionManager.appendMessage(userMsg("root"));
	target = sessionManager.appendMessage(assistantMsg("target"));
	sessionManager.appendMessage(userMsg("the branch being left"));
	return { session, sessionManager, outcomes, tempDir };
}

/**
 * Queues two Bash results and injects `first` into the first one's append. Returns the error notices the session
 * emits for its Bash results.
 */
function queueTwoBashResults(
	session: AgentSession,
	sessionManager: SessionManager,
	first: FirstAppend,
): { notices: string[]; attempts: string[] } {
	let streaming = true;
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
	for (const text of [COMMAND, "second Bash command"]) {
		session.recordBashResult(text, {
			output: text,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: text.length,
			outputLines: 1,
			outputBytes: text.length,
		});
	}
	streaming = false;
	expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
	vi.spyOn(logger, "error").mockImplementation(() => {});
	vi.spyOn(logger, "warn").mockImplementation(() => {});
	const attempts: string[] = [];
	const append = sessionManager.appendMessage.bind(sessionManager);
	vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
		if (message.role !== "bashExecution") return append(message);
		attempts.push(message.command);
		if (message.command !== COMMAND) return append(message);
		session.abortBranchSummary();
		if (first === "the abort lands and the append fails before writing") throw new Error(ERROR);
		return append(message);
	});
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.level === "error" && event.source === "bash") notices.push(event.message);
	});
	return { notices, attempts };
}

describe("an extension command's ctx.navigateTree through the print and RPC command context", () => {
	async function navigateFromTheCommand(first: FirstAppend) {
		const { session, sessionManager, outcomes } = await sessionWithANavigatingCommand();
		await initializeExtensions(session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		const { notices, attempts } = queueTwoBashResults(session, sessionManager, first);
		await session.prompt("/lost-bash-navigate");
		expect(attempts[0], "UNKNOWN: the navigation's flush did not try the first result").toBe(COMMAND);
		expect(outcomes, "UNKNOWN: the command did not navigate").toHaveLength(1);
		return { outcome: outcomes[0], notices };
	}

	it("control: a cancellation with no lost Bash result answers only that it was cancelled", async () => {
		const row = await navigateFromTheCommand("the abort lands");
		expect(row.outcome).toEqual({ cancelled: true });
		expect(row.notices).toEqual([]);
	});

	it("answers the lost Bash result to the extension and names it to the person", async () => {
		const row = await navigateFromTheCommand("the abort lands and the append fails before writing");
		expect(row.outcome).toEqual({ cancelled: true, lostBashResult: { command: COMMAND, error: ERROR } });
		expect(row.notices).toEqual([expect.stringContaining(COMMAND)]);
		expect(row.notices[0]).toContain(ERROR);
	});
});

describe("an extension command's ctx.navigateTree through the ACP command context", () => {
	/** Runs the command over a real ACP agent; `wire` is what its client received for the command (answer and updates). */
	async function navigateFromTheCommandOverAcp(first: FirstAppend) {
		const { session, sessionManager, outcomes, tempDir } = await sessionWithANavigatingCommand();
		const frames: unknown[] = [];
		const connection = {
			sessionUpdate: async (update: unknown) => {
				frames.push(update);
			},
			extNotification: async (method: string, params: unknown) => {
				frames.push({ method, params });
			},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async () => session);
		cleanups.push(() => agent.dispose());
		const { sessionId } = await agent.newSession({ cwd: tempDir.path(), mcpServers: [] });
		const prompt = (text: string) => agent.prompt({ sessionId, prompt: [{ type: "text", text }] });
		// A command's output reaches this client: the recorder sees what the client is sent.
		const control = "ACP client output control";
		await prompt(`/rename ${control}`);
		expect(JSON.stringify(frames), "UNKNOWN: the client received no command output").toContain(control);
		frames.length = 0;
		const { attempts } = queueTwoBashResults(session, sessionManager, first);
		const response = await prompt("/lost-bash-navigate");
		expect(attempts[0], "UNKNOWN: the navigation's flush did not try the first result").toBe(COMMAND);
		expect(outcomes, "UNKNOWN: the command did not navigate").toHaveLength(1);
		return { outcome: outcomes[0], wire: JSON.stringify({ response, frames }) };
	}

	it("control: a cancellation with no lost Bash result answers only that it was cancelled, and tells the client of no loss", async () => {
		const row = await navigateFromTheCommandOverAcp("the abort lands");
		expect(row.outcome).toEqual({ cancelled: true });
		expect(row.wire.includes(COMMAND)).toBe(false);
	});

	it("answers the lost Bash result to the extension", async () => {
		const row = await navigateFromTheCommandOverAcp("the abort lands and the append fails before writing");
		expect(row.outcome).toEqual({ cancelled: true, lostBashResult: { command: COMMAND, error: ERROR } });
	});

	it("names the lost Bash result, with its error, to the ACP client", async () => {
		const row = await navigateFromTheCommandOverAcp("the abort lands and the append fails before writing");
		expect(row.wire, "the ACP client was not told which Bash result was lost").toContain(COMMAND);
		expect(row.wire).toContain(ERROR);
	});
});

describe("a navigation whose session_before_tree hook's answer lands the abort", () => {
	/** What the hook answer's `summary` getter does each time the session reads it. */
	type SummaryGetter =
		| "answers nothing"
		| "lands the abort"
		| "answers a summary"
		| "lands the abort, then throws"
		| "its summary's text lands the abort, its details throw"
		| "its cancel lands the abort, then throws"
		| "its cancel throws, landing no abort";

	/**
	 * Navigates to the session's second entry, with a summary when `summarize`. The session_before_tree hook answers
	 * with `cancel` and `summary` getters (extension code the session reads after the hooks ran) that do what `getter`
	 * says; the abort is the navigation's own, as Esc in /tree or RPC abort_branch_summary lands it while the hook
	 * runs. Reads the answer (or what the navigation rejected with) and whether the leaf left the branch it was on;
	 * `counts` gets how many times the `cancel` getter ran.
	 */
	async function navigateWithASummaryGetter(
		getter: SummaryGetter,
		summarize = false,
		counts?: { cancelReads: number },
	) {
		const tempDir = TempDir.createSync("@pi-tree-getter-abort-");
		cleanups.push(() => tempDir.removeSync());
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const modelRegistry = new ModelRegistry(authStorage);
		const runtime = new ExtensionRuntime();
		const hook: { session?: AgentSession; reads: number; cancelReads: number } = { reads: 0, cancelReads: 0 };
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_tree", () => ({
					get cancel(): boolean | undefined {
						hook.cancelReads++;
						if (getter === "its cancel lands the abort, then throws") {
							hook.session?.abortBranchSummary();
							throw new Error("the hook's cancel getter threw after the abort");
						}
						if (getter === "its cancel throws, landing no abort")
							throw new Error("the hook's cancel getter threw");
						return undefined;
					},
					get summary() {
						hook.reads++;
						if (getter === "lands the abort, then throws" && hook.reads > 1) {
							throw new Error("the hook's getter threw after the abort");
						}
						if (getter === "lands the abort" || getter === "lands the abort, then throws") {
							hook.session?.abortBranchSummary();
						}
						if (getter === "its summary's text lands the abort, its details throw") {
							return {
								get summary() {
									hook.session?.abortBranchSummary();
									return "the hook's summary";
								},
								get details(): unknown {
									throw new Error("the hook's details getter threw after the abort");
								},
							};
						}
						return getter === "answers nothing" || getter === "lands the abort"
							? undefined
							: { summary: "the hook's summary" };
					},
				}));
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"reads-the-summary",
		);
		const runner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: () => {
					throw new Error("this test must not call a model");
				},
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner: runner,
		});
		hook.session = session;
		cleanups.push(() => session.dispose());
		sessionManager.appendMessage(userMsg("root"));
		const target = sessionManager.appendMessage(assistantMsg("target"));
		const left = sessionManager.appendMessage(userMsg("the branch being left"));
		const outcome: unknown = await session
			.navigateTree(target, { summarize })
			.catch((error: unknown) => ({ rejected: String(error) }));
		expect(hook.reads + hook.cancelReads, "UNKNOWN: the session never read the hook's answer").toBeGreaterThan(0);
		if (counts) counts.cancelReads = hook.cancelReads;
		return { outcome, leafMoved: sessionManager.getLeafId() !== left };
	}

	it("control: without a summary, a getter that lands no abort lets the navigation commit", async () => {
		const row = await navigateWithASummaryGetter("answers nothing");
		expect(row.outcome, JSON.stringify(row)).toMatchObject({ cancelled: false });
		expect(row.leafMoved).toBe(true);
	});

	it("without a summary, cancels as aborted, and leaves the leaf where it was, when the getter lands the abort", async () => {
		const row = await navigateWithASummaryGetter("lands the abort");
		expect(row, JSON.stringify(row)).toEqual({ outcome: { cancelled: true, aborted: true }, leafMoved: false });
	});

	it("control: with a summary, the hook's summary commits when its getter lands no abort", async () => {
		const row = await navigateWithASummaryGetter("answers a summary", true);
		expect(row.outcome, JSON.stringify(row)).toMatchObject({ cancelled: false });
		expect(row.leafMoved).toBe(true);
	});

	it("with a summary, cancels as aborted when the getter lands the abort and a later read of it would throw", async () => {
		const row = await navigateWithASummaryGetter("lands the abort, then throws", true);
		expect(row, JSON.stringify(row)).toEqual({ outcome: { cancelled: true, aborted: true }, leafMoved: false });
	});

	it("with a summary, cancels as aborted when the summary's own text getter lands the abort and its details getter throws", async () => {
		const row = await navigateWithASummaryGetter("its summary's text lands the abort, its details throw", true);
		expect(row, JSON.stringify(row)).toEqual({ outcome: { cancelled: true, aborted: true }, leafMoved: false });
	});

	it("control: with a summary, the session reads the answer's cancel, and the navigation commits", async () => {
		const counts = { cancelReads: 0 };
		const row = await navigateWithASummaryGetter("answers a summary", true, counts);
		expect(row.outcome, JSON.stringify(row)).toMatchObject({ cancelled: false });
		expect(counts.cancelReads, JSON.stringify(counts)).toBeGreaterThan(0);
	});

	it("with a summary, reads the answer's cancel once", async () => {
		const counts = { cancelReads: 0 };
		await navigateWithASummaryGetter("answers a summary", true, counts);
		expect(counts.cancelReads, JSON.stringify(counts)).toBe(1);
	});

	it("control: a navigation rejects with the error of a cancel getter that throws and lands no abort", async () => {
		const row = await navigateWithASummaryGetter("its cancel throws, landing no abort");
		expect(row, JSON.stringify(row)).toEqual({
			outcome: { rejected: "Error: the hook's cancel getter threw" },
			leafMoved: false,
		});
	});

	it("cancels as aborted, and leaves the leaf where it was, when the answer's cancel getter lands the abort and then throws", async () => {
		const row = await navigateWithASummaryGetter("its cancel lands the abort, then throws");
		expect(row, JSON.stringify(row)).toEqual({ outcome: { cancelled: true, aborted: true }, leafMoved: false });
	});
});
