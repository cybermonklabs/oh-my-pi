/**
 * The fate of an owner report's copy that the IRC bus kept in the owner's mailbox (`IrcDeliveryReceipt.kept`) settles
 * the report's claim on its job's result when it comes, and never holds the sender: the task executor relays a wake
 * turn's output to the other wake recipients only once its owner report returns. And a copy the owner's session admits
 * into its context is that copy's one delivery: a failed journal write admits nothing, so the copy the bus keeps for
 * the next read is the only one, and the owner gets the result once.
 */
import { afterEach, expect, it, vi } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sendUnconfirmedOwnerReport } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-owner-report-kept-fate" });
const parent = "KeptFateParent";
const child = "KeptFateChild";
const marker = "KEPT-FATE-REPORT-MARKER-3093";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function parentSession(manager: AsyncJobManager, title: string): Promise<AgentSession> {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: (): MockResponse => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	await live.sessionManager.setSessionName(title, "user");
	return live;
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

const text = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
	result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
const count = (haystack: string) => haystack.split(marker).length - 1;
const inContext = (live: AgentSession) =>
	live.agent.state.messages.filter(message => JSON.stringify(message).includes(marker)).length;

/** Resolves with the first claim settlement `manager` records (a report's claim settles through it). */
function firstSettlement(manager: AsyncJobManager): Promise<boolean> {
	const settled = Promise.withResolvers<boolean>();
	const settle = manager.settleResultClaim.bind(manager);
	vi.spyOn(manager, "settleResultClaim").mockImplementation((ref, delivered) => {
		settle(ref, delivered);
		settled.resolve(delivered);
	});
	return settled.promise;
}

/** Resolves once the bus keeps a copy of a send for the recipient's next read. */
function firstKept(): Promise<void> {
	const kept = Promise.withResolvers<void>();
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (receipt.kept) kept.resolve();
		return receipt;
	});
	return kept.promise;
}

it("a report with no claim returns once the bus keeps its copy, before the owner reads it", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, "owner waiting to read");
	vi.spyOn(main, "deliverIrcMessage").mockRejectedValue(new Error("owner admission failed"));
	const sending = sendUnconfirmedOwnerReport(child, parent, marker);
	try {
		await withTimeout(sending, 2_000, "the sender still waits on the owner's mailbox");
		expect(IrcBus.global().unreadCount(parent)).toBe(1);
		expect(IrcBus.global().take(parent, child)?.body).toContain(marker);
	} finally {
		IrcBus.global().take(parent, child);
		await sending.catch(() => undefined);
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

it("a report with a claim returns once the bus keeps its copy; the copy's read then keeps the claim", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, "owner of a claimed report");
	const publisher = new AsyncJobManager({});
	vi.spyOn(main, "deliverIrcMessage").mockRejectedValue(new Error("owner admission failed"));
	const id = publisher.publishCompleted(
		"task",
		"unbound result",
		{ text: marker },
		{ id: "claimed-report", ownerId: parent },
	);
	const registration = publisher.getJob(id)?.registration;
	const settled = firstSettlement(publisher);
	const sending = sendUnconfirmedOwnerReport(child, parent, () =>
		publisher.claimResult({ id, registration }, { route: "report", instanceId: undefined, holdsEntry: undefined }),
	);
	try {
		await withTimeout(sending, 2_000, "the sender still waits on the owner's mailbox");
		const whileKept = publisher.resultClaimHolder(id);
		expect(IrcBus.global().take(parent, child)?.body).toContain(marker);
		const read = await withTimeout(settled, 2_000, "the read did not settle the claim");
		expect({ whileKept, read, afterRead: publisher.resultClaimHolder(id) }).toEqual({
			whileKept: "reporting",
			read: true,
			afterRead: "reported",
		});
	} finally {
		IrcBus.global().take(parent, child);
		await sending.catch(() => undefined);
		await publisher.dispose({ timeoutMs: 1_000 });
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

it("a report whose journal write threw in a plan-mode owner reaches the owner once", async () => {
	const manager = new AsyncJobManager({});
	const main = await parentSession(manager, "owner in plan mode");
	const publisher = new AsyncJobManager({});
	try {
		main.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const append = main.sessionManager.appendCustomMessage.bind(main.sessionManager);
		let thrown = 0;
		vi.spyOn(main.sessionManager, "appendCustomMessage").mockImplementation(((...args: unknown[]) => {
			if (thrown === 0 && JSON.stringify(args).includes(marker)) {
				thrown++;
				throw new Error("journal write failed");
			}
			return (append as (...a: unknown[]) => unknown)(...args);
		}) as typeof main.sessionManager.appendCustomMessage);
		const kept = firstKept();
		const settled = firstSettlement(publisher);
		const id = publisher.publishCompleted(
			"task",
			"bound result",
			{ text: marker },
			{
				id: "admitted-then-threw",
				ownerId: parent,
				agentId: child,
				ownerInstanceId: main.instanceId,
				ownerConversation: { instanceId: main.instanceId },
			},
		);
		await withTimeout(kept, 2_000, "the bus kept no copy");
		expect(IrcBus.global().unreadCount(parent)).toBe(1);
		const admitted = inContext(main);
		// The idle TTL parks the owner before its next read: the bus forgets it and its mailbox.
		AgentRegistry.global().setStatus(parent, "parked");
		AgentRegistry.global().setStatus(parent, "idle");
		expect(await withTimeout(settled, 2_000, "the dropped copy did not settle the claim")).toBe(false);
		const tool = new WaitTool(ownerToolSession(main, publisher));
		const byWaits = [count(text(await tool.execute("w1", {}))), count(text(await tool.execute("w2", {})))];
		const seen = { thrown, admitted, byWaits, total: admitted + byWaits.reduce((a, b) => a + b, 0) };
		console.log(`journal throw: ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ thrown: 1, admitted: 0, byWaits: [1, 0], total: 1 });
	} finally {
		await publisher.dispose({ timeoutMs: 1_000 });
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);
