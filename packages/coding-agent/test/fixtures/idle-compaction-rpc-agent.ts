/**
 * RPC agent for test/rpc-idle-compaction.test.ts: a real SDK session in RPC mode whose one model is a mock that
 * every request reaches (turns, compaction summaries and recap turns alike). Each request's last message is written
 * as one JSON line to `requests.jsonl` in the working directory. `IDLE_COMPACTION=on|off` sets
 * `compaction.idleEnabled`; the idle threshold is below one turn's usage, and an idle recap is due 1 s after the
 * session settles.
 *
 * Idle compaction waits at least 60 s on its configured delay, but while a 1-hour prompt cache entry is live it runs
 * 5 s before the entry's refresh point instead (`IdleMaintenance`). The session reports such an entry, with its
 * refresh point always `REFRESH_IN_MS` away, so idle compaction is due 2.5 s after the session settles.
 *
 * Controls, each through a file in the working directory:
 * - A prompt starting with `hold:` waits in an extension's `input` hook: the hook writes `input-held` and waits for
 *   `input-release` to exist. For a prompt starting with `mark:`, the hook writes `input-marked` and returns.
 * - `GOAL_CONTINUATION=refuse`: goal continuations are on for RPC, and the session refuses each one when it is
 *   submitted, as it does a continuation whose turn can no longer start, and writes `continuation-refused`.
 *   `GOAL_CONTINUATION=on`: goal continuations are on for RPC; each one handed to the session writes
 *   `goal-prompt-entered`.
 * - Dictation records without a microphone. Stopping it, as a session change does first, writes `dictation-held`
 *   and waits for `dictation-release` to exist before it flushes.
 * - `HOLD_SUMMARY=1`: a compaction pass waits in a `session_before_compact` handler, after it has started and has
 *   its abort controller: the handler writes `summary-held` and waits for `summary-release` to exist, or for the
 *   pass to be aborted, as a handler that honors the pass's signal does. It writes `summary-aborted` when the pass
 *   is aborted meanwhile, and cancels the pass when `summary-cancel` exists once it is released.
 * - `HOLD_IDLE_READ=1`: the first idle pass finds the history not loaded and reads it first, before it has an abort
 *   controller: the read writes `read-held` and waits for `read-release` to exist.
 * - `HOLD_NEW_SESSION=1`: a session change to a new session, past its abort of running work, writes `new-held` and
 *   waits for `new-release` to exist before the session manager switches.
 * - `ABORT_REQUEST=<n>`: the n-th model request ends as aborted, so its turn is left unanswered.
 * - `HOLD_EXTENSION_TURN=1`: a model request whose last message is the extension's `Extension queued request` writes
 *   `extension-model-held` and waits for `extension-model-release` to exist.
 * - `FALLBACK=1`: the methods are handoff, then soft; handoff fails against the mock, so the first attempt falls
 *   back. Each attempt's end appends a line to `attempts`. The failed attempt's end handler writes
 *   `fallback-held` and waits for `fallback-release`; an attempt that starts after that waits in
 *   `session_before_compact`, writing `fallback-summary-held` until `fallback-summary-release` exists.
 * - `SESSION_FILE=1`: the session is written to disk, as a reload or a switch needs. `HAS_UI=1`: the session is
 *   created with a UI.
 * - `MODAL_INPUT=1`: the input hook of the prompt `Wait for modal` waits for the client to answer a `select` dialog.
 * - `MODAL_SUMMARY=1`: each compaction pass waits in `session_before_compact` for the client to answer a `select`
 *   dialog. Meanwhile, once `shutdown-go` exists, the extension calls `ctx.shutdown()` and writes
 *   `shutdown-requested`.
 * - The command `/arm-extension <action>` makes an extension wait for `extension-go` to exist, then act and write
 *   the outcome (or the error's message) to `extension-result`. `branch` and `navigate` call `ctx.branch()` or
 *   `ctx.navigateTree()` with the first user message. `send` calls `pi.sendUserMessage("Extension queued request")`
 *   and writes `extension-send-entered` before awaiting it. `abort` and `reload` call `ctx.abort()` and `ctx.reload()`,
 *   and `shutdown` calls `ctx.shutdown()`.
 *   `switch` writes another session whose last request, `Destination unanswered request`, has no answer, and calls
 *   `ctx.switchSession()` with it. All but `branch` and `navigate` write `done same=<whether the session id is
 *   unchanged>`.
 * - Each `auto_compaction_end` writes `compaction-result`: the session it ended in, whether it was aborted or
 *   committed, and whether the kept entry is on that session's branch.
 * - `MARK_READ=1`: once the server has read a frame with an `id`, it writes `read-<id>`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { RpcDictationController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
import { RpcInputDispatcher, runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getCacheWarmingDelayMs } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SttCallbacks, SttState, SttTarget } from "@oh-my-pi/pi-coding-agent/stt";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const cwd = process.cwd();
const requests = path.join(cwd, "requests.jsonl");
const usage = { input: 5_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 5_010 };

/** Write `marker`, then wait until the test writes `release`, or until `signal` aborts. */
async function holdUntil(marker: string, release: string, signal?: AbortSignal): Promise<void> {
	fs.writeFileSync(path.join(cwd, marker), "");
	while (!fs.existsSync(path.join(cwd, release)) && !signal?.aborted) await Bun.sleep(10);
}

const abortRequest = Number(Bun.env.ABORT_REQUEST ?? 0);
const fallback = Bun.env.FALLBACK === "1";
let requestCount = 0;
const mock = new MockModel({
	handler: async context => {
		const last = JSON.stringify(context.messages.at(-1) ?? null);
		fs.appendFileSync(requests, `${last}\n`);
		if (Bun.env.HOLD_EXTENSION_TURN === "1" && last.includes("Extension queued request"))
			await holdUntil("extension-model-held", "extension-model-release");
		if (++requestCount === abortRequest) return { content: [], usage, stopReason: "aborted" };
		return { content: ["Done."], usage };
	},
});
const goalContinuationRefused = Bun.env.GOAL_CONTINUATION === "refuse";
const goalContinuationWatched = Bun.env.GOAL_CONTINUATION === "on";

/** Lists the mock first, so side requests (the compaction summary, a recap) go to it too. */
class MockFirstModelRegistry extends ModelRegistry {
	override getAvailable(kind?: ModelKind | "all"): Model<Api>[] {
		return [mock, ...super.getAvailable(kind)];
	}
}

registerMockApi("test/idle-compaction-rpc-agent");
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("mock", "test-key");
const settings = Settings.isolated({
	"compaction.idleEnabled": Bun.env.IDLE_COMPACTION === "on",
	"compaction.idleThresholdTokens": 1_000,
	"compaction.idleTimeoutSeconds": 60,
	"compaction.methodOrder": fallback ? ["handoff", "soft"] : ["soft"],
	"compaction.keepRecentTokens": 1,
	"compaction.autoContinue": false,
	"recap.enabled": true,
	"recap.idleSeconds": 1,
	"async.enabled": false,
	"retry.enabled": false,
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"stt.enabled": true,
	...(goalContinuationRefused || goalContinuationWatched ? { "goal.continuationModes": ["rpc"] } : {}),
	"marketplace.autoUpdate": "off",
	modelRoles: { default: "mock/mock-model" },
});
const { session } = await createAgentSession({
	cwd,
	hasUI: Bun.env.HAS_UI === "1",
	agentDir: cwd,
	authStorage,
	modelRegistry: new MockFirstModelRegistry(authStorage),
	model: mock,
	settings,
	sessionManager: Bun.env.SESSION_FILE === "1" ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd),
	toolNames: [],
	disableExtensionDiscovery: true,
	extensions: [
		pi => {
			if (fallback) {
				let failed = false;
				pi.on("session_before_compact", async () => {
					if (fs.existsSync(path.join(cwd, "fallback-release")))
						await holdUntil("fallback-summary-held", "fallback-summary-release");
				});
				pi.on("auto_compaction_end", async event => {
					fs.appendFileSync(
						path.join(cwd, "attempts"),
						`${JSON.stringify({ aborted: event.aborted, committed: event.result !== undefined, error: event.errorMessage !== undefined })}\n`,
					);
					if (!event.errorMessage || failed) return;
					failed = true;
					await holdUntil("fallback-held", "fallback-release");
				});
			}
			if (Bun.env.MODAL_SUMMARY === "1") {
				pi.on("session_before_compact", async (_event, ctx) => {
					void (async () => {
						await holdUntil("shutdown-armed", "shutdown-go");
						ctx.shutdown();
						fs.writeFileSync(path.join(cwd, "shutdown-requested"), "");
					})();
					await ctx.ui.select("Release idle compaction", ["release"]);
				});
			}
			pi.on("input", async (event, ctx) => {
				if (Bun.env.MODAL_INPUT === "1" && event.text === "Wait for modal")
					await ctx.ui.select("Release input", ["release"]);
				if (event.text.startsWith("hold:")) await holdUntil("input-held", "input-release");
				if (event.text.startsWith("mark:")) fs.writeFileSync(path.join(cwd, "input-marked"), "");
				return undefined;
			});
			if (Bun.env.HOLD_SUMMARY === "1") {
				pi.on("session_before_compact", async event => {
					event.signal.addEventListener("abort", () => fs.writeFileSync(path.join(cwd, "summary-aborted"), ""));
					await holdUntil("summary-held", "summary-release", event.signal);
					return fs.existsSync(path.join(cwd, "summary-cancel")) ? { cancel: true } : undefined;
				});
			}
			pi.registerCommand("arm-extension", {
				description: "Change the session from an extension once the test says so",
				handler: async (args, ctx) => {
					void (async () => {
						await holdUntil("extension-armed", "extension-go");
						const action = args.trim();
						if (action !== "branch" && action !== "navigate") {
							try {
								const beforeId = ctx.sessionManager.getSessionId();
								if (action === "send") {
									const sent = pi.sendUserMessage("Extension queued request");
									fs.writeFileSync(path.join(cwd, "extension-send-entered"), "");
									await sent;
								}
								if (action === "abort") await ctx.abort();
								if (action === "reload") await ctx.reload();
								if (action === "shutdown") ctx.shutdown();
								if (action === "switch") {
									const other = SessionManager.create(cwd, cwd);
									other.appendMessage({
										role: "user",
										content: [{ type: "text", text: "Destination unanswered request" }],
										timestamp: Date.now(),
									});
									await other.ensureOnDisk();
									await other.flush();
									const target = other.getSessionFile()!;
									await other.close();
									await ctx.switchSession(target);
								}
								fs.writeFileSync(
									path.join(cwd, "extension-result"),
									`done same=${beforeId === ctx.sessionManager.getSessionId()}`,
								);
							} catch (cause) {
								fs.writeFileSync(path.join(cwd, "extension-result"), String(cause));
							}
							return;
						}
						const first = ctx.sessionManager
							.getBranch()
							.find(entry => entry.type === "message" && entry.message.role === "user");
						let result: unknown;
						try {
							result = action === "branch" ? await ctx.branch(first!.id) : await ctx.navigateTree(first!.id);
						} catch (cause) {
							result = { error: cause instanceof Error ? cause.message : String(cause) };
						}
						fs.writeFileSync(path.join(cwd, "extension-result"), JSON.stringify(result));
					})();
				},
			});
		},
	],
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
});

const TTL_MS = 3_600_000;
/** How far away the refresh point is. Idle compaction runs `COMPACTION_CACHE_LEAD_MS` (5 s) before it: after 2.5 s. */
const REFRESH_IN_MS = 7_500;
const refreshAfterMs = getCacheWarmingDelayMs(TTL_MS)!;
Object.defineProperty(session, "promptCacheEntry", {
	get: () => ({ tier: "long", ttlMs: TTL_MS, touchedAt: Date.now() - refreshAfterMs + REFRESH_IN_MS }),
});

if (goalContinuationWatched) {
	const promptCustomMessage = session.promptCustomMessage.bind(session);
	session.promptCustomMessage = (message, options) => {
		if (message.customType === "goal-continuation") fs.writeFileSync(path.join(cwd, "goal-prompt-entered"), "");
		return promptCustomMessage(message, options);
	};
}
if (goalContinuationRefused) {
	const promptCustomMessage = session.promptCustomMessage.bind(session);
	session.promptCustomMessage = async (message, options) => {
		if (message.customType !== "goal-continuation") return promptCustomMessage(message, options);
		fs.writeFileSync(path.join(cwd, "continuation-refused"), "");
		return false;
	};
}

if (Bun.env.HOLD_IDLE_READ === "1") {
	const manager = session.sessionManager;
	const isHistoryLoaded = manager.isHistoryLoaded.bind(manager);
	const loadHistory = manager.loadHistory.bind(manager);
	let readDone = false;
	manager.isHistoryLoaded = () => (readDone || !session.isIdleCompacting) && isHistoryLoaded();
	manager.loadHistory = async reason => {
		if (!readDone && session.isIdleCompacting) {
			await holdUntil("read-held", "read-release");
			readDone = true;
		}
		return loadHistory(reason);
	};
}

if (Bun.env.HOLD_NEW_SESSION === "1") {
	const manager = session.sessionManager;
	const newSession = manager.newSession.bind(manager);
	manager.newSession = async (...args) => {
		await holdUntil("new-held", "new-release");
		return newSession(...args);
	};
}

session.subscribe(event => {
	if (event.type !== "auto_compaction_end") return;
	const branch = session.sessionManager.getBranch();
	const firstKept = event.result?.firstKeptEntryId;
	fs.writeFileSync(
		path.join(cwd, "compaction-result"),
		JSON.stringify({
			sessionId: session.sessionManager.getSessionId(),
			aborted: event.aborted,
			committed: event.result !== undefined,
			keptOnBranch: firstKept === undefined ? undefined : branch.some(entry => entry.id === firstKept),
		}),
	);
});

/** Records at once; its flush waits for the test (see the controls above). */
class HeldDictationController implements RpcDictationController {
	state: SttState = "idle";
	#target: SttTarget | undefined;
	#callbacks: SttCallbacks | undefined;

	async start(target: SttTarget, callbacks: SttCallbacks): Promise<void> {
		this.#target = target;
		this.#callbacks = callbacks;
		this.state = "recording";
		callbacks.onStateChange("recording");
		target.setVolatileText("hello");
	}

	async stop(): Promise<void> {
		if (this.state !== "recording") return;
		this.state = "transcribing";
		this.#callbacks?.onStateChange("transcribing");
		await holdUntil("dictation-held", "dictation-release");
		this.#target?.commitVolatileText("hello world");
		this.state = "idle";
		this.#callbacks?.onStateChange("idle");
	}

	dispose(): void {
		this.state = "idle";
	}
}

if (Bun.env.MARK_READ === "1") {
	const dispatch = RpcInputDispatcher.prototype.dispatch;
	RpcInputDispatcher.prototype.dispatch = function (this: RpcInputDispatcher, parsed: unknown): void {
		dispatch.call(this, parsed);
		const id = typeof parsed === "object" && parsed !== null && "id" in parsed ? parsed.id : undefined;
		if (typeof id === "string") fs.writeFileSync(path.join(cwd, `read-${id}`), "");
	};
}

await runRpcMode(session, { createDictationController: () => new HeldDictationController() });
