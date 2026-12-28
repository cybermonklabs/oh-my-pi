/**
 * One rule for a parent transition during a wake: a transition that keeps the parent's instance keeps the
 * conversation, so the report it asked for reaches it once as its task result; one that ends the conversation's jobs
 * gives a new instance, as a `/new` does. The parent's message wakes a kept-alive child (a wake job bound to the
 * parent's conversation at the wake); while the child's turn holds, the parent stays ("none"), forks the whole session
 * ("fork": the conversation goes on in the copy), promotes a `/btw` answer ("btw": a branch, whose commit cancels the
 * parent's jobs), or runs `/new` ("new").
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-KEPT-CONVERSATION-5521";
const unconfirmed = "It is not a task result of this conversation.";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function btwAssistant(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "A side answer." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function seenBy(live: AgentSession): { marked: number; unmarked: number } {
	const seen = { marked: 0, unmarked: 0 };
	for (const message of live.agent.state.messages) {
		const text = JSON.stringify(message);
		if (!text.includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		if (typeof body === "string" && body.includes(unconfirmed)) seen.marked++;
		else seen.unmarked++;
	}
	return seen;
}

it.each([
	["none", true],
	["fork", true],
	["btw", false],
	["new", false],
] as const)(
	"keeps the asked report with the conversation only through a transition that keeps its instance: %s",
	async (transition, keeps) => {
		const manager = new AsyncJobManager({});
		const { live: main } = rows.session({
			model: rows.sol,
			sessionManager: SessionManager.create(rows.dir, rows.dir),
			extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
			answer: () => ({ content: ["parent acknowledges"] }),
		});
		AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: main });
		await main.prompt("First question of the parent");
		await withTimeout(main.waitForIdle(), 5_000, "the parent's first turn did not finish");
		await main.sessionManager.flush();
		const ready = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		const step: AgentTool = {
			name: "hold_step",
			label: "hold",
			description: "hold until released",
			parameters: type({}),
			execute: async () => {
				ready.resolve();
				await go.promise;
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		let calls = 0;
		const { live } = rows.session({
			model: rows.sol,
			tools: [step],
			extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
			answer: () =>
				++calls === 1
					? { content: [{ type: "toolCall" as const, name: step.name, arguments: {} }] }
					: { content: [marker] },
		});
		AgentRegistry.global().register({
			id: child,
			displayName: child,
			kind: "sub",
			parentId: parent,
			session: live,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(live, {
			id: child,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			structured: false,
			storeMaskCwd: rows.dir,
		});
		const asked = main.instanceId;
		const fileBefore = main.sessionFile;
		try {
			const sent = await IrcBus.global().send({
				from: parent,
				to: child,
				body: "Please check the build for this conversation.",
				fromInstance: asked,
				fromSession: sessionNameOf(main),
			});
			expect(sent.outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the wake did not start");
			expect(manager.getJob(child)?.ownerInstanceId).toBe(asked);
			if (transition === "fork") expect(await main.fork()).toBe(true);
			if (transition === "new") expect(await main.newSession()).toBe(true);
			if (transition === "btw") {
				const leafId = main.sessionManager.getLeafId();
				if (!leafId) throw new Error("Expected a leaf");
				const result = await main.branchFromBtw(
					"side question",
					btwAssistant(),
					leafId,
					main.sessionManager.getSessionId(),
				);
				expect(result.cancelled).toBe(false);
			}
			const afterTransition = {
				kept: main.instanceId === asked,
				fileChanged: main.sessionFile !== fileBefore,
				// Cancelled (or cancelled and evicted) by the transition: no longer running right after it.
				cancelled: manager.getJob(child)?.status !== "running",
			};
			go.resolve();
			await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
			await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
			await manager.waitForAll();
			await manager.drainDeliveries({ filter: { ownerId: parent } });
			await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
			expect(afterTransition).toEqual({ kept: keeps, fileChanged: transition !== "none", cancelled: !keeps });
			// A kept conversation gets the report it asked for once, as its result. A transition that ended the
			// conversation's jobs is the owner ending its own work: nothing reaches the copy as its result.
			expect(seenBy(main)).toEqual(keeps ? { marked: 0, unmarked: 1 } : { marked: 0, unmarked: 0 });
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);
