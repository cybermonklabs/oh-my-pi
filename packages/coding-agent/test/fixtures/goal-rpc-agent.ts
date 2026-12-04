import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGoalContinuationModes } from "@oh-my-pi/pi-coding-agent/goals/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

// Real SDK session (goal tool registered as in production), RPC dispatch and goal
// runtime; only the model is scripted.
// GOAL_RPC_CONTINUATION="1" opts into `goal.continuationModes: ["rpc"]`.
// GOAL_RPC_SCRIPT="complete" (default): the first goal turn does some work and ends; only
// the next (continuation) turn completes the goal with the goal tool.
// GOAL_RPC_SCRIPT="idle": every turn replies with text only (no progress).
// GOAL_RPC_SCRIPT="slow": the first model call stalls until the host aborts it or runs /goaltest-release.
// GOAL_RPC_SCRIPT="slow-idle": as "slow", but the released call replies with text only (no progress).
// GOAL_RPC_PLAN="1": the session starts in plan mode.
// GOAL_RPC_RESTRICT="1": a `--no-tools --tools read` session (restricted to `read`).
// GOAL_RPC_PROBE_FILE (probe only): one JSON line per event, stamped with performance.timeOrigin + performance.now().
const cwd = process.cwd();
const probeFile = Bun.env.GOAL_RPC_PROBE_FILE;
function probe(event: string, data: Record<string, unknown> = {}): void {
	if (!probeFile) return;
	const line = { t: performance.timeOrigin + performance.now(), side: "child", event, ...data };
	fs.appendFileSync(probeFile, `${JSON.stringify(line)}\n`);
}
function sessionState(): Record<string, unknown> {
	return {
		isStreaming: session.isStreaming,
		agentStreaming: session.agent.state.isStreaming,
		transitioning: session.isSessionTransitioning,
		admittedSubmission: session.hasAdmittedSubmission,
		queued: session.queuedMessageCount,
	};
}
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
cfgAsyncEnabled.set(settings, false);
cfgGoalContinuationModes.set(settings, Bun.env.GOAL_RPC_CONTINUATION === "1" ? ["rpc"] : ["interactive"]);
const slowTurnRelease = Promise.withResolvers<void>();
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	// GOAL_RPC_PERSIST=1: a file-backed session, so /goaltest-reload really reopens it.
	sessionManager: Bun.env.GOAL_RPC_PERSIST === "1" ? SessionManager.create(cwd) : SessionManager.inMemory(cwd),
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
	...(Bun.env.GOAL_RPC_RESTRICT === "1" ? { restrictToolNames: true, toolNames: ["read"] } : {}),
	// Extension commands that change the session (/goaltest-new-session), navigate within it (/goaltest-navigate-here),
	// end the "slow" script's stalled turn (/goaltest-release), enter vibe mode, in which a new session is refused
	// before anything is torn down (/goaltest-vibe), or start a turn nobody prompted (/goaltest-wake).
	extensions: [
		pi => {
			pi.registerCommand("goaltest-vibe", {
				description: "enter vibe mode",
				handler: async () => {
					session.setVibeModeState({ enabled: true });
				},
			});
			pi.registerCommand("goaltest-wake", {
				description: "start a turn nobody prompted, as a delivery or job wake does",
				handler: async () => {
					probe("wake command sends its custom message", sessionState());
					const wake = { customType: "goaltest-wake", content: "Wake up.", display: false };
					pi.sendMessage(wake, { triggerTurn: true });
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
let slowTurnPending = Bun.env.GOAL_RPC_SCRIPT === "slow" || Bun.env.GOAL_RPC_SCRIPT === "slow-idle";
const mock = createMockModel({
	handler: async (_context, options) => {
		const callStart = performance.now();
		if (!slowTurnPending) {
			probe("provider call returns at once");
			return turns.shift() ?? { content: ["Nothing left to do."] };
		}
		probe("provider call stalls");
		slowTurnPending = false;
		const signal = options?.signal;
		const stalled = Promise.withResolvers<void>();
		void slowTurnRelease.promise.then(stalled.resolve);
		if (signal?.aborted) stalled.resolve();
		else signal?.addEventListener("abort", () => stalled.resolve(), { once: true });
		await stalled.promise;
		probe("provider stalled call ends", { ms: performance.now() - callStart, aborted: signal?.aborted === true });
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
if (probeFile) {
	session.subscribe(event => {
		if (event.type === "agent_start" || event.type === "agent_end" || event.type === "agent_pause") {
			probe(`session ${event.type}`, sessionState());
		} else if (event.type === "message_start" && event.message.role !== "assistant") {
			probe("session message_start", {
				role: event.message.role,
				customType: "customType" in event.message ? event.message.customType : undefined,
			});
		}
	});
	// The agent's own events, which reach the session only while it is attached to the agent.
	session.agent.subscribe(event => {
		if (event.type === "agent_start" || event.type === "agent_end") probe(`agent ${event.type}`, sessionState());
	});
	setInterval(() => probe("state", sessionState()), 1000).unref();
}
if (Bun.env.GOAL_RPC_PLAN === "1") {
	session.setPlanModeState({ enabled: true, planFilePath: path.join(cwd, "plan.md") });
}
await runRpcMode(session);
