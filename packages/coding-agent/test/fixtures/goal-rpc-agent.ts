import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGoalContinuationModes } from "@oh-my-pi/pi-coding-agent/goals/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

// Real SDK session (goal tool registered as in production), RPC dispatch and goal
// runtime; only the model is scripted.
// GOAL_RPC_CONTINUATION="1" opts into `goal.continuationModes: ["rpc"]`.
// GOAL_RPC_SCRIPT="complete" (default): the first goal turn does some work and ends; only
// the next (continuation) turn completes the goal with the goal tool.
// GOAL_RPC_SCRIPT="idle": every turn replies with text only (no progress).
// GOAL_RPC_SCRIPT="slow": the first model call stalls until the host aborts it or runs /goaltest-release.
// GOAL_RPC_SCRIPT="slow-idle": as "slow", but the released call replies with text only (no progress).
// The stall holds the first model call of the process, whichever turn makes it; /goaltest-await-stall answers once
// that call is stalled.
// GOAL_RPC_PLAN="1": the session starts in plan mode.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
cfgAsyncEnabled.set(settings, false);
cfgGoalContinuationModes.set(settings, Bun.env.GOAL_RPC_CONTINUATION === "1" ? ["rpc"] : ["interactive"]);
const slowTurnRelease = Promise.withResolvers<void>();
const slowTurnStalled = Promise.withResolvers<void>();
const slowTurnAborted = Promise.withResolvers<void>();
const budgetAbort = Bun.env.GOAL_RPC_SCRIPT === "budget-abort";
const typedResultReady = Promise.withResolvers<void>();
const scopeHold = Bun.env.GOAL_RPC_SCOPE_HOLD;
const scopeRelease = Promise.withResolvers<void>();
let scopeArmed = false;
let scopeHeld = false;
function holdScope(): Promise<void> {
	scopeHeld = true;
	session.emitNotice("info", "Goal scope preparation is held.", "goaltest-scope-held");
	return scopeRelease.promise;
}
// RPC input is ordered behind the held objective, so its release must not use that queue.
if (scopeHold) {
	const watcher = fs.watch(cwd, (_event, filename) => {
		if (filename !== "goaltest-scope-release") return;
		watcher.close();
		scopeRelease.resolve();
	});
	watcher.unref();
}
// GOAL_RPC_PERSIST=1: a file-backed session, so /goaltest-reload really reopens it.
const sessionManager = Bun.env.GOAL_RPC_PERSIST === "1" ? SessionManager.create(cwd) : SessionManager.inMemory(cwd);
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager,
	authStorage,
	modelRegistry,
	settings,
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	// Extension commands that change the session (/goaltest-new-session), navigate within it (/goaltest-navigate-here),
	// or end the "slow" script's stalled turn (/goaltest-release) or wait for it (/goaltest-await-stall).
	extensions: [
		pi => {
			let sendingTypedInput = false;
			pi.registerCommand("goaltest-send", {
				description: "relay authorized typed input through the extension API",
				handler: async args => {
					sendingTypedInput = true;
					try {
						const result = await pi
							.sendUserInput(args, { tag: "goaltest-input", origin: "outside" })
							.catch(error => ({
								error: error instanceof Error ? error.message : String(error),
							}));
						await Bun.write(path.join(cwd, "goaltest-send.json"), JSON.stringify(result));
						typedResultReady.resolve();
					} finally {
						sendingTypedInput = false;
					}
				},
			});
			if (scopeHold) {
				pi.on("goal_updated", event => {
					if (scopeArmed || event.goal?.status !== "active") return;
					scopeArmed = true;
					if (scopeHold === "deferred") {
						session.setDeferredExtensionLoader(holdScope);
					} else if (scopeHold === "maintenance") {
						const wait = SessionMaintenance.prototype.waitForMaintenanceCleanup;
						SessionMaintenance.prototype.waitForMaintenanceCleanup = async function (this: SessionMaintenance) {
							SessionMaintenance.prototype.waitForMaintenanceCleanup = wait;
							await holdScope();
							return wait.call(this);
						};
					}
				});
				if (scopeHold === "input") {
					pi.on("input", async event => {
						if (event.source === "extension") await holdScope();
					});
				}
				pi.registerCommand("goaltest-await-scope-result", {
					description: "wait for a relayed goal command to finish after its held preparation",
					handler: async () => {
						await typedResultReady.promise;
					},
				});
			}
			if (Bun.env.GOAL_RPC_TYPED_RACE === "reopen") {
				pi.on("input", async event => {
					if (event.source !== "extension") return;
					const original = sessionManager.getSessionId();
					const originalFile = sessionManager.getSessionFile();
					if (!originalFile || !(await session.newSession()))
						throw new Error("goaltest: could not open a new session");
					const temporary = sessionManager.getSessionId();
					if (!(await session.switchSession(originalFile)))
						throw new Error("goaltest: could not reopen the session");
					await Bun.write(
						path.join(cwd, "goaltest-reopen.json"),
						JSON.stringify({ original, temporary, reopened: sessionManager.getSessionId() }),
					);
				});
			}
			const withdrawGoalStatus = Bun.env.GOAL_RPC_WITHDRAW_GOAL_STATUS;
			const withdrawGoalBudget = Bun.env.GOAL_RPC_WITHDRAW_GOAL_BUDGET;
			if (withdrawGoalStatus) {
				let withdrew = false;
				pi.on("goal_updated", async (event, ctx) => {
					if (!sendingTypedInput || withdrew || event.goal?.status !== withdrawGoalStatus) return;
					if (withdrawGoalBudget && event.goal.tokenBudget !== Number(withdrawGoalBudget)) return;
					withdrew = true;
					const result = ctx.withdrawQueued?.(["goaltest-input"]);
					await Bun.write(
						path.join(cwd, "goaltest-withdraw.json"),
						JSON.stringify({ ...result, goalStatus: session.getGoalModeState()?.goal.status ?? null }),
					);
				});
			}
			if (budgetAbort) {
				pi.on("goal_updated", async event => {
					if (sendingTypedInput && event.goal?.status === "budget-limited") await slowTurnAborted.promise;
				});
				pi.registerCommand("goaltest-await-typed-result", {
					description: "wait for the typed command result even if the enclosing RPC prompt was aborted",
					handler: async () => {
						await typedResultReady.promise;
					},
				});
			}
			pi.registerCommand("goaltest-await-stall", {
				description: "answer once the slow script's first model call is stalled",
				handler: async () => {
					await slowTurnStalled.promise;
				},
			});
			pi.registerCommand("goaltest-new-session", {
				description: "start a new session from an extension; any argument text is then sent as a prompt",
				handler: async (args, ctx) => {
					await ctx.newSession();
					if (args.trim()) pi.sendUserMessage(args.trim());
				},
			});
			pi.registerCommand("goaltest-reload", {
				description: "reload the session from disk",
				handler: async (_args, ctx) => {
					await ctx.reload();
				},
			});
			pi.registerCommand("goaltest-release", {
				description: "let the stalled first turn of the slow script finish",
				handler: async () => {
					slowTurnRelease.resolve();
				},
			});
			pi.registerCommand("goaltest-navigate-here", {
				description: "navigate to the current leaf (no session change)",
				handler: async (_args, ctx) => {
					const leaf = ctx.sessionManager.getLeafId();
					if (leaf) await ctx.navigateTree(leaf);
				},
			});
		},
	],
});
const turns: MockResponse[] =
	Bun.env.GOAL_RPC_SCRIPT === "complete" || Bun.env.GOAL_RPC_SCRIPT === undefined
		? [
				{ content: [{ type: "toolCall", id: "t1", name: "goal", arguments: { op: "get" } }] },
				{ content: ["Step one done."] },
				{ content: [{ type: "toolCall", id: "t2", name: "goal", arguments: { op: "complete" } }] },
				{ content: ["Goal complete."] },
			]
		: [];
const budgetNormalize = Bun.env.GOAL_RPC_SCRIPT === "budget-normalize";
if (budgetAbort || budgetNormalize) turns.push({ content: ["Used fixture tokens."], usage: { input: 20, output: 5 } });
let slowTurnPending =
	budgetAbort || budgetNormalize || Bun.env.GOAL_RPC_SCRIPT === "slow" || Bun.env.GOAL_RPC_SCRIPT === "slow-idle";
const mock = createMockModel({
	handler: async (_context, options) => {
		const scripted = turns.shift();
		if (scripted) return scripted;
		if (!slowTurnPending) return { content: ["Nothing left to do."] };
		slowTurnPending = false;
		const signal = options?.signal;
		const stalled = Promise.withResolvers<void>();
		slowTurnStalled.resolve();
		void slowTurnRelease.promise.then(stalled.resolve);
		const onAbort = () => {
			slowTurnAborted.resolve();
			stalled.resolve();
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		await stalled.promise;
		// An aborted stall ends through the mock's delay path, which reports a delay under an aborted signal as an aborted request.
		return {
			content:
				Bun.env.GOAL_RPC_SCRIPT === "slow-idle"
					? ["Still working."]
					: [{ type: "toolCall", id: "s1", name: "goal", arguments: { op: "get" } }],
			...(signal?.aborted ? { delayMs: 1 } : {}),
		};
	},
});
session.agent.streamFn = mock.stream;
if (scopeHold) {
	const abort = session.abort.bind(session);
	session.abort = options => {
		session.emitNotice("info", "Goal scope abort has started.", "goaltest-scope-abort");
		return abort(options);
	};
	const normalize = SessionProviderBoundary.prototype.normalizeAgentMessageImages;
	SessionProviderBoundary.prototype.normalizeAgentMessageImages = async function <T extends AgentMessage>(
		this: SessionProviderBoundary,
		message: T,
		model?: Model,
	): Promise<T> {
		const record: AgentMessage = message;
		if (
			!scopeHeld &&
			record.role === "custom" &&
			((scopeHold === "context" && record.customType === "goal-mode-context") ||
				(scopeHold === "budget" && record.customType === "goal-budget-limit"))
		) {
			await holdScope();
		}
		return (await normalize.call(this, message, model)) as T;
	};
}
if (Bun.env.GOAL_RPC_PLAN === "1") {
	session.setPlanModeState({ enabled: true, planFilePath: path.join(cwd, "plan.md") });
}
await runRpcMode(session);
