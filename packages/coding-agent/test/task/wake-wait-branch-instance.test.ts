/**
 * A `branch()` of the owner session while a `wait` watches its wake job. `branch()` neither aborts the run nor
 * requires idle; it gives the session a new instance id at its start and commits it later. The wake job settles
 * inside that window. The wait started in the asking conversation and asks for the result as that conversation (its
 * instance, read when the wait started), so it takes the report, not the conversation the branch is installing.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-wait-branch-instance" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-WAITING-TURN-5521";
const firstPrompt = "First question of the asking conversation";
const secondPrompt = "Second question of the asking conversation";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function parentSession(manager: AsyncJobManager): Promise<AgentSession> {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	await live.sessionManager.setSessionName("asking owner", "user");
	return live;
}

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
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return { content: [{ type: "toolCall" as const, name: step.name, arguments: {} }] };
			return { content: [marker] };
		},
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
	return { live, ready, go };
}

function reportsToParent(): Array<{ msg: IrcSend; receipt: Promise<IrcDeliveryReceipt> }> {
	const sends: Array<{ msg: IrcSend; receipt: Promise<IrcDeliveryReceipt> }> = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((msg, signal, onKept) => {
		const receipt = send(msg, signal, onKept);
		if (msg.from === child && msg.to === parent && msg.body.includes(marker)) sends.push({ msg, receipt });
		return receipt;
	});
	return sends;
}

function ownerToolSession(live: AgentSession, manager: AsyncJobManager): ToolSession {
	return {
		cwd: rows.dir,
		hasUI: false,
		taskDepth: 0,
		settings: Settings.isolated({ "launch.enabled": false }),
		getAgentId: () => parent,
		getAgentSession: () => live,
		getSessionFile: () => null,
		asyncJobManager: manager,
		agentRegistry: AgentRegistry.global(),
	} as unknown as ToolSession;
}

async function promptAndSettle(main: AgentSession, text: string): Promise<void> {
	await main.prompt(text);
	await withTimeout(main.waitForIdle(), 5_000, "the parent's turn did not finish");
}

function promptEntry(main: AgentSession, text: string): string {
	const entry = main.getUserMessagesForBranching().find(message => message.text === text);
	if (!entry) throw new Error(`Expected the prompt "${text}"`);
	return entry.entryId;
}

it("a wait that watches a wake job keeps its report across a branch() that starts while it waits", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager);
	await promptAndSettle(main, firstPrompt);
	await promptAndSettle(main, secondPrompt);
	const reports = reportsToParent();
	const { live, ready, go } = heldChild(manager);
	try {
		const asking = sessionNameOf(main);
		const sent = await IrcBus.global().send({
			from: parent,
			to: child,
			body: "work for the second question",
			fromInstance: main.instanceId,
			fromSession: asking,
		});
		expect(sent.outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the message did not wake the child");
		const startInstance = main.instanceId;
		const waiting = new WaitTool(ownerToolSession(main, manager)).execute("wait-across-branch", {});
		const watched = manager.isDeliverySuppressed(child);
		// The job settles inside the branch's instance change: from its first manager flush, after the new id.
		let instanceInWindow: string | undefined;
		let waitText: string | undefined;
		const sm = main.sessionManager;
		const flush = sm.flush.bind(sm);
		let armed = true;
		vi.spyOn(sm, "flush").mockImplementation(async () => {
			if (armed && main.instanceId !== startInstance) {
				armed = false;
				instanceInWindow = main.instanceId;
				go.resolve();
				const result = await withTimeout(waiting, 8_000, "the wait did not return");
				waitText = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			}
			return flush();
		});
		const branched = await withTimeout(main.branch(promptEntry(main, firstPrompt)), 10_000, "branch hung");
		if (waitText === undefined) {
			go.resolve();
			const result = await withTimeout(waiting, 8_000, "the wait did not return");
			waitText = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		}
		await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await manager.waitForAll();
		await manager.drainDeliveries({ filter: { ownerId: parent } });
		await Promise.all(reports.map(report => report.receipt));
		await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
		const transcript = JSON.stringify(main.agent.state.messages);
		const state = {
			watched,
			branchCancelled: branched.cancelled,
			jobSettledInWindow: instanceInWindow !== undefined && instanceInWindow !== startInstance,
			waitReturnsReport: waitText.includes(marker),
			waitSaysMoved: waitText.includes("moved to another conversation"),
			markedReports: reports.length,
			inTranscriptAfter: transcript.includes(marker),
		};
		console.log(`wait across branch: ${JSON.stringify(state)}\n--- wait text ---\n${waitText}`);
		expect(state).toMatchObject({
			watched: true,
			branchCancelled: false,
			jobSettledInWindow: true,
			waitReturnsReport: true,
			waitSaysMoved: false,
			markedReports: 0,
		});
	} finally {
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 30_000);
