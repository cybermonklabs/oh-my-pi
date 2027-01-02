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

async function holdUntil(marker: string, release: string, signal?: AbortSignal): Promise<void> {
	fs.writeFileSync(path.join(cwd, marker), "");
	while (!fs.existsSync(path.join(cwd, release)) && !signal?.aborted) await Bun.sleep(10);
}

function recordManualOutcome(compaction: Promise<unknown>): Promise<void> {
	return compaction.then(
		() => fs.writeFileSync(path.join(cwd, "manual-committed"), ""),
		(error: unknown) => fs.writeFileSync(path.join(cwd, "manual-failed"), String(error)),
	);
}

const SUMMARY_SYSTEM_PROMPT_TEXT = "coding-assistant conversations in the exact specified structured format";
const HANDOFF_PROMPT_TEXT = "Write a handoff document for another instance of yourself";
const HANDOFF_DOCUMENT = "## Goal\nFix the parser.\n\n## Next Steps\n1. Fix the parser.";
const firstMethodFails = Bun.env.FIRST_METHOD_FAILS === "1";

const mock = new MockModel({
	handler: async context => {
		mock.calls.length = 0;
		const request = JSON.stringify(context.messages.at(-1) ?? null);
		fs.appendFileSync(requests, `${request}\n`);
		if (firstMethodFails && JSON.stringify(context.systemPrompt ?? null).includes(SUMMARY_SYSTEM_PROMPT_TEXT)) {
			return { throw: "summary model unavailable" };
		}
		if (request.includes(HANDOFF_PROMPT_TEXT)) return { content: [HANDOFF_DOCUMENT], usage };
		return { content: ["Done."], usage };
	},
});

class MockFirstModelRegistry extends ModelRegistry {
	override getAvailable(kind?: ModelKind | "all"): Model<Api>[] {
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
				"compaction.idleMethodOrder": firstMethodFails ? ["soft", "handoff"] : ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"recap.enabled": true,
				"recap.idleSeconds": 1,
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
	...(Bun.env.THRESHOLD_TOKENS ? { systemPrompt: "You are a test agent." } : {}),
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
				pi.on("auto_compaction_end", async (event, ctx) => {
					if (!event.errorMessage?.includes("trying the next preferred compaction method")) return;
					fs.writeFileSync(path.join(cwd, "fallback-state"), `isCompacting=${session.isCompacting}`);
					if (Bun.env.FALLBACK_COMPACTS === "1") recordManualOutcome(ctx.compact());
					await holdUntil("fallback-held", "fallback-release");
					fs.writeFileSync(path.join(cwd, "fallback-returned"), "");
					void (async () => {
						while (session.isCompacting) await Bun.sleep(10);
						fs.writeFileSync(path.join(cwd, "compaction-over"), "");
					})();
				});
			}
			if (Bun.env.MANUAL_DURING_IDLE === "1") {
				let compactions = 0;
				pi.on("session_before_compact", async (event, ctx) => {
					compactions++;
					if (compactions === 1) {
						const manual = recordManualOutcome(ctx.compact());
						if (Bun.env.IDLE_AWAITS_MANUAL === "1") await manual;
						else await holdUntil("idle-held", "idle-release");
						return undefined;
					}
					event.signal.addEventListener("abort", () => fs.writeFileSync(path.join(cwd, "manual-aborted"), ""));
					await holdUntil("manual-held", "manual-release", event.signal);
					return undefined;
				});
			}
			const requestShutdown = (ctx: { shutdown(): void }): void => {
				ctx.shutdown();
				fs.writeFileSync(path.join(cwd, "shutdown-requested"), "");
			};
			const on = pi.on.bind(pi) as unknown as (
				event: string,
				handler: (event: { signal?: unknown }, ctx: { shutdown(): void }) => Promise<undefined>,
			) => void;
			for (const heldHook of Bun.env.HOLD_HOOK?.split(",") ?? []) {
				let held = false;
				on(heldHook, async (event, ctx) => {
					if (held) return undefined;
					held = true;
					if (event.signal instanceof AbortSignal) {
						event.signal.addEventListener(
							"abort",
							() => fs.writeFileSync(path.join(cwd, "hook-signal-aborted"), ""),
							{ once: true },
						);
					}
					await holdUntil("hook-held", "hook-release");
					if (Bun.env.SHUTDOWN_AFTER_HOLD === "1") requestShutdown(ctx);
					fs.writeFileSync(path.join(cwd, "hook-returned"), "");
					return undefined;
				});
			}
			if (Bun.env.SHUTDOWN_DURING_SWITCH === "1") {
				pi.on("session_before_switch", async (_event, ctx) => {
					ctx.shutdown();
					await holdUntil("switch-held", "switch-release");
					return undefined;
				});
			}
			if (Bun.env.SHUTDOWN_HOOK === "auto_compaction_start") {
				pi.on("auto_compaction_start", async (_event, ctx) => requestShutdown(ctx));
			}
			if (Bun.env.SHUTDOWN_HOOK === "auto_compaction_end") {
				pi.on("auto_compaction_end", async (_event, ctx) => requestShutdown(ctx));
			}
			if (Bun.env.SWITCH_OBSERVER === "same") {
				pi.on("session_before_switch", async () => {
					fs.writeFileSync(path.join(cwd, "switch-entered"), "");
					return undefined;
				});
			}
			if (startupTurn) {
				pi.on("session_start", async () => {
					const ended = Promise.withResolvers<void>();
					const stop = session.subscribe(event => {
						if (event.type === "agent_end") ended.resolve();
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
			pi.registerCommand("start-compact", {
				description: "Start a manual compaction without waiting for it",
				handler: async (_args, ctx) => {
					void recordManualOutcome(ctx.compact());
				},
			});
		},
		pi => {
			if (Bun.env.BEFORE_COMPACT_OBSERVER === "1") pi.on("session_before_compact", async () => undefined);
			if (Bun.env.SWITCH_OBSERVER === "other") {
				const on = pi.on.bind(pi) as unknown as (event: string, handler: () => Promise<undefined>) => void;
				for (const hook of (Bun.env.HOLD_HOOK ?? "auto_compaction_start").split(","))
					on(hook, async () => undefined);
				pi.on("session_before_switch", async () => {
					fs.writeFileSync(path.join(cwd, "switch-entered"), "");
					return undefined;
				});
			}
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

const stopIdleCompaction = session.stopIdleCompaction.bind(session);
session.stopIdleCompaction = () => {
	const ended = stopIdleCompaction();
	fs.appendFileSync(path.join(cwd, "idle-stops"), `${ended ? "pass" : "none"}\n`);
	if (!ended || Bun.env.HOLD_STOPPED_PASS !== "1") return ended;
	return ended.then(() => holdUntil("stopped-pass-held", "stopped-pass-release"));
};

const abort = session.abort.bind(session);
const heldAbortCall = Number(Bun.env.HOLD_ABORT_CALL ?? 0);
let abortCalls = 0;
session.abort = options => {
	const aborted = abort(options);
	fs.appendFileSync(path.join(cwd, "aborts"), "abort\n");
	const call = ++abortCalls;
	if (call !== heldAbortCall) return aborted;
	return aborted.then(() => holdUntil(`abort-${call}-held`, `abort-${call}-release`));
};

await runRpcMode(session);
