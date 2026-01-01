/**
 * A leaf move back past the turn that asked a kept-alive child takes that ask off the owner conversation's branch,
 * so the child's report is not a task result of the branch the conversation is on now. A bare `wait` in the new
 * branch holds that rule as the delivery sink does: it does not watch the job, the result's claim refuses a
 * conversation whose branch no longer holds the asking entry, so the wait returns nothing of it, and the report
 * arrives marked. Control: a leaf move that keeps the asking prompt, where the wait watches the job and returns the
 * report.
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

const rows = useRouteRows({ name: "wake-owner-leaf-wait" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-ASKING-TURN-9917";
const firstPrompt = "First question of the asking conversation";
const secondPrompt = "Second question of the asking conversation";
const laterPrompt = "A different topic on another branch";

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

it.each(["moves back past the asking prompt", "keeps the asking prompt"] as const)(
	"a bare wait in the owner conversation after a leaf move that %s",
	async move => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager);
		await promptAndSettle(main, firstPrompt);
		const reports = reportsToParent();
		const { live, ready, go } = heldChild(manager);
		try {
			const asking = sessionNameOf(main);
			expect(asking?.entryId).toBeDefined();
			const sent = await IrcBus.global().send({
				from: parent,
				to: child,
				body: "work for the first question",
				fromInstance: main.instanceId,
				fromSession: asking,
			});
			expect(sent.outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the message did not wake the child");
			if (move === "moves back past the asking prompt") {
				expect((await main.navigateTree(promptEntry(main, firstPrompt), { origin: "outside" })).cancelled).toBe(
					false,
				);
			} else {
				await promptAndSettle(main, secondPrompt);
				expect((await main.navigateTree(promptEntry(main, secondPrompt), { origin: "outside" })).cancelled).toBe(
					false,
				);
			}
			await promptAndSettle(main, laterPrompt);
			const held = main.holdsEntry(asking!.entryId!);
			const waiting = new WaitTool(ownerToolSession(main, manager)).execute("new-branch-wait", {});
			// Whether the wait watches the job: a watched job's delivery waits for the wait.
			const watched = manager.isDeliverySuppressed(child);
			go.resolve();
			const result = await withTimeout(waiting, 8_000, "the wait did not return");
			const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
			await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
			await manager.waitForAll();
			await manager.drainDeliveries({ filter: { ownerId: parent } });
			await Promise.all(reports.map(report => report.receipt));
			await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
			const state = {
				held,
				watched,
				waitReturnsReport: text.includes(marker),
				markedReports: reports.length,
				markedSaysMovedBack: reports.some(report => report.msg.body.includes("moved back past")),
			};
			console.log(`leaf-wait (${move}): ${JSON.stringify(state)}\n--- wait text ---\n${text}`);
			if (move === "moves back past the asking prompt") {
				// Item 7: the asking turn left the branch, so the report is not this branch's task result; it goes
				// as one marked message that says the conversation moved back past the asking turn.
				expect(state).toEqual({
					held: false,
					watched: false,
					waitReturnsReport: false,
					markedReports: 1,
					markedSaysMovedBack: true,
				});
			} else {
				// Control: the asking prompt is still on the branch, so the wait takes the report.
				expect(state).toEqual({
					held: true,
					watched: true,
					waitReturnsReport: true,
					markedReports: 0,
					markedSaysMovedBack: false,
				});
			}
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);
