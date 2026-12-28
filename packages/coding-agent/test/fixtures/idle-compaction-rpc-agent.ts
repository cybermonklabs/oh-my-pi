/**
 * RPC agent for test/rpc-idle-compaction.test.ts: a real SDK session in RPC mode whose one model is a mock that every
 * request reaches (turns, compaction summaries and recap turns alike). Each request's last message is appended as one
 * JSON line to `requests.jsonl` in the working directory.
 *
 * Settings: `IDLE_COMPACTION=on|off` sets `compaction.idleEnabled`; the idle threshold is below one turn's usage. The
 * idle recap is on and due 1 s after the session settles, so a recap RPC mode let through would show within the
 * tests' waits. `SETTINGS_FILE=1` reads the settings from `config.yml` in the working directory, which the test
 * writes, and persists to it, instead of an in-memory settings object. `THRESHOLD_TOKENS=<n>` sets
 * `compaction.thresholdTokens`, so a turn whose usage passes it ends in a threshold compaction.
 *
 * Idle compaction waits at least 60 s on its configured delay, but while a 1-hour prompt cache entry is live it runs
 * 5 s before the entry's refresh point (`IdleMaintenance`). The session reports such an entry, with its refresh point
 * always `REFRESH_IN_MS` away, so idle compaction is due 2.5 s after the session settles.
 *
 * Controls, each through a file in the working directory:
 * - A prompt starting with `gate:` waits in an extension's `input` hook: the hook writes `gate-held`, waits for
 *   `gate-release` to exist, and then handles the input itself, so the prompt starts no turn.
 * - `HOLD_SUMMARY=1`: a compaction pass waits in a `session_before_compact` handler, after it has started and has its
 *   abort controller: the handler writes `summary-held` and waits for `summary-release` to exist, or for the pass to
 *   be aborted, as a handler that honors the pass's signal does. It writes `summary-aborted` when the pass is aborted.
 * - `STARTUP_TURN=1`: a `session_start` handler prompts the session with `Startup request`, waits for that turn to
 *   end, writes `startup-held` and waits for `startup-release` to exist, so startup ends only then.
 * - The command `/arm-shutdown` makes the extension wait for `shutdown-go` to exist, then call `ctx.shutdown()` and
 *   write `shutdown-requested`.
 * - The command `/persist-recap-seconds` writes `recap.idleSeconds: 2` to the persisted (global) settings layer.
 * - The command `/compacting-state` writes `isCompacting=<session.isCompacting>` to `compacting-state`.
 * - `SESSION_FILE=1`: the session is written to disk, as a switch needs.
 * - Each recap the session records appends its text to `recaps`.
 * - `FIRST_METHOD_FAILS=1`: the method order is `soft`, then `handoff`, and the mock fails every summary request (the
 *   ones with the summarization system prompt), so the `soft` method fails and the pass hands over to `handoff`,
 *   whose document request the mock answers. The mock is the only model listed. When a method's
 *   `auto_compaction_end` says the pass goes on to the next method, an extension handler writes
 *   `isCompacting=<session.isCompacting>` to `fallback-state`, writes `fallback-held` and waits for
 *   `fallback-release` to exist: the hand-over waits for the handler.
 * - `MANUAL_DURING_IDLE=1`: the first `session_before_compact` (the idle pass's) calls `ctx.compact()` and then waits,
 *   whatever the pass's signal says, until `idle-release` exists: the manual compaction starts and aborts the idle
 *   pass, which unwinds only once released. It writes `idle-held` first. The manual compaction's own
 *   `session_before_compact` writes `manual-held` and waits for `manual-release`, or for its signal to abort, when it
 *   writes `manual-aborted`. When `ctx.compact()` settles, the extension writes `manual-committed`, or
 *   `manual-failed` with the error.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { cfgRecapIdleSeconds } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getCacheWarmingDelayMs } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const cwd = process.cwd();
const requests = path.join(cwd, "requests.jsonl");
const usage = { input: 5_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 5_010 };

/** Write `marker`, then wait until the test writes `release`, or until `signal` aborts. */
async function holdUntil(marker: string, release: string, signal?: AbortSignal): Promise<void> {
	fs.writeFileSync(path.join(cwd, marker), "");
	while (!fs.existsSync(path.join(cwd, release)) && !signal?.aborted) await Bun.sleep(10);
}

/** Text of the summarization system prompt, which only compaction summary requests carry. */
const SUMMARY_SYSTEM_PROMPT_TEXT = "coding-assistant conversations in the exact specified structured format";
const firstMethodFails = Bun.env.FIRST_METHOD_FAILS === "1";

const mock = new MockModel({
	handler: async context => {
		fs.appendFileSync(requests, `${JSON.stringify(context.messages.at(-1) ?? null)}\n`);
		if (firstMethodFails && JSON.stringify(context.systemPrompt ?? null).includes(SUMMARY_SYSTEM_PROMPT_TEXT)) {
			return { throw: "summary model unavailable" };
		}
		return { content: ["Done."], usage };
	},
});

/** Lists the mock first, so side requests (the compaction summary, a recap) go to it too. */
class MockFirstModelRegistry extends ModelRegistry {
	override getAvailable(kind?: ModelKind | "all"): Model<Api>[] {
		// A failed summary must not go on to another listed model.
		if (firstMethodFails) return [mock];
		return [mock, ...super.getAvailable(kind)];
	}
}

registerMockApi("test/idle-compaction-rpc-agent");
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("mock", "test-key");
const settings =
	Bun.env.SETTINGS_FILE === "1"
		? await Settings.loadIsolated({ cwd, agentDir: cwd })
		: Settings.isolated({
				"compaction.idleEnabled": Bun.env.IDLE_COMPACTION === "on",
				"compaction.idleThresholdTokens": 1_000,
				"compaction.idleTimeoutSeconds": 60,
				"compaction.methodOrder": firstMethodFails ? ["soft", "handoff"] : ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"recap.enabled": true,
				"recap.idleSeconds": 1,
				"async.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				"marketplace.autoUpdate": "off",
				modelRoles: { default: "mock/mock-model" },
				...(Bun.env.THRESHOLD_TOKENS ? { "compaction.thresholdTokens": Number(Bun.env.THRESHOLD_TOKENS) } : {}),
			});
const startupTurn = Bun.env.STARTUP_TURN === "1";
const { session } = await createAgentSession({
	cwd,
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
			pi.on("input", async event => {
				if (!event.text.startsWith("gate:")) return undefined;
				await holdUntil("gate-held", "gate-release");
				return { handled: true };
			});
			if (Bun.env.HOLD_SUMMARY === "1") {
				pi.on("session_before_compact", async event => {
					event.signal.addEventListener("abort", () => fs.writeFileSync(path.join(cwd, "summary-aborted"), ""));
					await holdUntil("summary-held", "summary-release", event.signal);
					return undefined;
				});
			}
			if (firstMethodFails) {
				pi.on("auto_compaction_end", async event => {
					if (!event.errorMessage?.includes("trying the next preferred compaction method")) return;
					fs.writeFileSync(path.join(cwd, "fallback-state"), `isCompacting=${session.isCompacting}`);
					await holdUntil("fallback-held", "fallback-release");
				});
			}
			if (Bun.env.MANUAL_DURING_IDLE === "1") {
				let compactions = 0;
				pi.on("session_before_compact", async (event, ctx) => {
					compactions++;
					if (compactions === 1) {
						ctx.compact().then(
							() => fs.writeFileSync(path.join(cwd, "manual-committed"), ""),
							(error: unknown) => fs.writeFileSync(path.join(cwd, "manual-failed"), String(error)),
						);
						await holdUntil("idle-held", "idle-release");
						return undefined;
					}
					event.signal.addEventListener("abort", () => fs.writeFileSync(path.join(cwd, "manual-aborted"), ""));
					await holdUntil("manual-held", "manual-release", event.signal);
					return undefined;
				});
			}
			if (startupTurn) {
				// A turn that runs and settles while RPC startup still runs. `pi.sendUserMessage` would wait for
				// `session_start` to return (extension sends are held until then), so prompt the session directly.
				pi.on("session_start", async () => {
					const ended = Promise.withResolvers<void>();
					const stop = session.subscribe(event => {
						if (event.type === "agent_end" && event.isTerminal !== false) ended.resolve();
					});
					void session.prompt("Startup request").catch(() => {});
					await ended.promise;
					stop();
					await holdUntil("startup-held", "startup-release");
				});
			}
			pi.registerCommand("arm-shutdown", {
				description: "Request shutdown once the test says so",
				handler: async (_args, ctx) => {
					void (async () => {
						await holdUntil("shutdown-armed", "shutdown-go");
						ctx.shutdown();
						fs.writeFileSync(path.join(cwd, "shutdown-requested"), "");
					})();
				},
			});
			pi.registerCommand("persist-recap-seconds", {
				description: "Write recap.idleSeconds to the persisted settings",
				handler: async () => {
					cfgRecapIdleSeconds.set(session.settings, 2);
				},
			});
			pi.registerCommand("compacting-state", {
				description: "Write whether the session reports a compaction",
				handler: async () => {
					fs.writeFileSync(path.join(cwd, "compacting-state"), `isCompacting=${session.isCompacting}`);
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

const recordRecap = session.sessionManager.recordRecap.bind(session.sessionManager);
session.sessionManager.recordRecap = recap => {
	fs.appendFileSync(path.join(cwd, "recaps"), `${JSON.stringify(recap)}\n`);
	return recordRecap(recap);
};

await runRpcMode(session);
