/**
 * A report-less wake turn whose own run queued a reply to the owner conversation that woke it (ReadWake4Anth
 * finding 1). "live": the owner keeps its session. "parked": the owner parked (record kept, same instance, journal
 * kept) after it woke the turn and before the reply was written. The reply goes to the same conversation in both
 * rows, so both rows settle the wake job the same way: the send's queue entry carries the parked record's
 * instance, read where the send started.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { callingConversation } from "@oh-my-pi/pi-coding-agent/irc/calling-conversation";
import { enqueueSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentRegistry, refInstanceId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";
import { inspectedResult } from "../helpers/job-result";

const rows = useRouteRows({ name: "wake-parked-owner-reply" });
const parent = "WakeParent";

/**
 * The sender of a message the session `self` queues, as a real `agent://` write of its own tool session reads it
 * where the call starts: the conversation and the run of `self`.
 */
function senderOf(self: AgentSession) {
	const caller = callingConversation({ getAgentSession: () => self });
	return { senderInstanceId: caller.instanceId, senderSession: caller.session, senderRun: caller.run };
}
const child = "WakeChild";

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function holdQueuedMessages(manager: AsyncJobManager) {
	const release = Promise.withResolvers<void>();
	const register = manager.register.bind(manager);
	vi.spyOn(manager, "register").mockImplementation((jobType, label, run, options) => {
		if (jobType !== "message") return register(jobType, label, run, options);
		const jobId = register(
			jobType,
			label,
			async context => {
				await release.promise;
				return run(context);
			},
			options,
		);
		manager.watchJobs([jobId]);
		return jobId;
	});
	return { release: () => release.resolve() };
}

it.each(["live", "parked"] as const)(
	"settles a report-less wake by its own reply queued for the owner conversation that woke it: owner %s",
	async ownerState => {
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink(parent, () => {});
		const held = holdQueuedMessages(manager);
		const registry = AgentRegistry.global();
		const owner = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused parent"] }) }).live;
		registry.register({
			id: parent,
			displayName: parent,
			kind: "sub",
			session: owner,
			status: "idle",
			sessionFile: `${rows.dir}/Main/${parent}.jsonl`,
		});
		const asked = refInstanceId(registry.get(parent));
		let queued = false;
		const send: AgentTool = {
			name: "send_held",
			label: "Send",
			description: "Queue a reply to the parent",
			parameters: type({}),
			execute: async () => {
				if (ownerState === "parked") {
					// As the lifecycle parks an idle agent: the session goes, the record and its instance stay.
					registry.detachSession(parent);
					registry.setStatus(parent, "parked");
				}
				const result = enqueueSend(
					manager,
					{ registry, senderId: child, ...senderOf(live), sessionFileHint: `${rows.dir}/Main/${child}.jsonl` },
					{ to: parent, message: "The answer, for the conversation that asked" },
				);
				queued = true;
				return result;
			},
		};
		const { live } = rows.session({
			model: rows.sol,
			tools: [send],
			extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
			answer: () =>
				queued
					? { content: [], stopReason: "stop" }
					: { content: [{ type: "toolCall", name: send.name, arguments: {} }] },
		});
		registry.register({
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
		try {
			const woke = await IrcBus.global().send({ from: parent, to: child, body: "Report.", fromInstance: asked });
			expect(woke.outcome).toBe("woken");
			await live.waitForIdle();
			await withTimeout(live.waitForIrcReplies(), 5_000, "The wake did not finish");
			const job = manager.getJob(child)!;
			await job.promise.catch(() => undefined);
			const result = inspectedResult(manager, job);
			const state = {
				queued,
				ownerStatus: registry.get(parent)?.status,
				ownerInstance: refInstanceId(registry.get(parent)) === asked,
				jobBoundToAsker: job.ownerInstanceId === asked,
				// The reply is still in the queue when the wake decides.
				stillQueued: IrcBus.global().pendingReplyDeliveries(child, parent, 0).length,
				status: job.status,
				text: job.status === "completed" ? result?.text : result?.error,
			};
			console.log(`RW4A parked-owner ${ownerState}: ${JSON.stringify(state)}`);
			expect(state).toMatchObject({
				queued: true,
				ownerStatus: ownerState === "parked" ? "parked" : "idle",
				ownerInstance: true,
				jobBoundToAsker: true,
				stillQueued: 1,
				status: "completed",
			});
			expect(state.text).toContain("queued a message during this turn");
		} finally {
			held.release();
			await live.waitForIdle();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);
