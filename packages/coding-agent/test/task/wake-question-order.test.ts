/**
 * A running child that two conversations of its owner's name ask: an older one and the current one, in either
 * order. The current conversation's `wait` waits for the answer to its own question, the child's wake job is the
 * current conversation's, and the result reaches it once, as its own. If the older conversation's later question
 * replaced the current one's, the current `wait` said "Nothing to wait for" and the result came after it.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { inspectedResult } from "../helpers/job-result";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-ASKING-CONVERSATION-7641";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const called = (name: string) => ({ content: [{ type: "toolCall" as const, name, arguments: {} }] });

/** A main session under the owner's name, registered as its holder. */
function parentSession(
	manager: AsyncJobManager,
	tools: AgentTool[] = [],
	answer: () => MockResponse = () => ({ content: ["done"] }),
) {
	const { live } = rows.session({
		model: rows.sol,
		tools,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer,
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return live;
}

/** A kept-alive child of `parent` whose first wake request holds in a tool call, then answers with the marker. */
function heldChild(manager: AsyncJobManager) {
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
		answer: () => (++calls === 1 ? called(step.name) : { content: [marker] }),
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
		artifactsDir: rows.dir,
	});
	return { live, ready, go };
}

/** Messages of `live` that hold the marker other than a marked owner report: the result, as its own. */
function resultsIn(live: AgentSession): number {
	return live.agent.state.messages.filter(message => {
		if (!JSON.stringify(message).includes(marker)) return false;
		const details = message.role === "custom" ? message.details : undefined;
		return !(details && typeof details === "object" && Reflect.get(details, "wakeRelay") === true);
	}).length;
}

it.each([false, true])(
	"the current conversation's wait waits for its own question when the older one asks last: %p",
	async olderLast => {
		const manager = new AsyncJobManager({});
		const registry = AgentRegistry.global();
		const { live, ready, go } = heldChild(manager);
		const prior = parentSession(manager);
		const joined: string[] = [];
		live.subscribe(event => {
			if (event.type === "message_end" && live.isParentIrcSteer(event.message)) {
				joined.push(live.parentIrcSteerInstance(event.message) ?? "unknown");
			}
		});
		/** `session` asks the child by an `agent://` write, as a tool of that conversation does. */
		const ask = async (session: AgentSession) => {
			const tools = {
				taskDepth: 1,
				agentRegistry: registry,
				getAgentId: () => parent,
				getAgentSession: () => session,
				getSessionFile: () => null,
				settings: session.settings,
				asyncJobManager: manager,
			};
			const result = await new AgentProtocolHandler().write(
				new URL(`agent://${child}`) as never,
				`please report to ${session.instanceId}`,
				{ session: tools } as never,
			);
			const jobId = result.details?.message?.jobId;
			if (result.isError || !jobId) throw new Error(`the send was refused: ${JSON.stringify(result)}`);
			const job = manager.getJob(jobId);
			await job?.promise;
			if (job?.status !== "completed") throw new Error(`the send failed: ${inspectedResult(manager, job)?.error}`);
		};
		let current: AgentSession | undefined;
		let answer = "";
		const askAndWait: AgentTool = {
			name: "ask_wait",
			label: "ask and wait",
			description: "ask the child, then wait",
			parameters: type({}),
			execute: async (id, _args, signal) => {
				const self = current;
				if (!self) throw new Error("no current conversation");
				if (!olderLast) await ask(prior);
				await ask(self);
				if (olderLast) await ask(prior);
				const wait = new WaitTool({
					agentRegistry: registry,
					getAgentId: () => parent,
					getAgentSession: () => self,
					settings: self.settings,
					asyncJobManager: manager,
				} as never);
				const waiting = wait.execute(id, {}, signal);
				go.resolve();
				const value = await waiting;
				answer = JSON.stringify(value.content);
				return value;
			},
		};
		const sibling = rows.session({
			model: rows.sol,
			extra: { agentId: "Sibling", agentKind: "sub" },
			answer: () => ({ content: ["peer done"] }),
		}).live;
		registry.register({
			id: "Sibling",
			kind: "sub",
			parentId: parent,
			status: "idle",
			displayName: "Sibling",
			session: sibling,
		});
		try {
			const woken = await IrcBus.global().send({
				from: "Sibling",
				to: child,
				fromInstance: sibling.instanceId,
				body: "do work",
			});
			expect(woken.outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the child's wake did not start");
			let asked = false;
			const session = parentSession(manager, [askAndWait], () => {
				if (asked) return { content: ["done"] };
				asked = true;
				return called(askAndWait.name);
			});
			current = session;
			await withTimeout(
				session.prompt("ask for a reply", { attribution: "user", throwOnDrop: true }),
				9_000,
				"the parent's turn did not end",
			);
			await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
			await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
			await manager.waitForAll();
			await manager.drainDeliveries({ filter: { ownerId: parent } });
			await withTimeout(session.waitForIdle(), 5_000, "the current conversation did not finish");
			await withTimeout(prior.waitForIdle(), 5_000, "the older conversation did not finish");
			expect({
				joinedCurrent: joined.includes(session.instanceId),
				joinedPrior: joined.includes(prior.instanceId),
				ownedByCurrent: manager.getJob(child)?.ownerInstanceId === session.instanceId,
				waited: answer !== "" && !answer.includes("Nothing to wait for"),
				results: resultsIn(session),
			}).toEqual({ joinedCurrent: true, joinedPrior: true, ownedByCurrent: true, waited: true, results: 1 });
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	15_000,
);
