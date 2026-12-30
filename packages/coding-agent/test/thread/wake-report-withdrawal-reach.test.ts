/**
 * Every way the owner takes something of the manager's sends a withdrawal no mailbox kept again. The budget
 * withdraws `reach-lost`; four mailbox overflows drop the notice and its three resends, so the person is warned and
 * the owner has no copy. Then the owner is reached once: a delivery sink takes another result, `wait` (the real tool)
 * or a snapshot claim takes one, an eval cell's claim takes one, a vibe session reads the claim it holds again, a
 * work pool batch consumes one, a report of another job is delivered, the owner reads another lost report's notice,
 * or the owner reads a child's text-only report. Each of these has the withdrawal said again. Nothing reaching the
 * owner, or a text-only report the owner never reads, says nothing (controls).
 */
import { afterEach, expect, test, vi } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { sendUnconfirmedOwnerReport, UNTOLD_LOSSES_MESSAGE_TYPE } from "../../src/irc/owner-report";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import type { ToolSession } from "../../src/tools";
import { WaitTool } from "../../src/tools/wait";
import { type RowSession, useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-withdrawal-reach-rows" });
const ownerId = "ReportOwner";
const fillerOwner = "FillerOwner";
const mailboxCap = 100;
const budget = mailboxCap - 1;
const viewer = { instanceId: "owner-conversation", holdsEntry: undefined };

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function nextTurn(actualTimer: typeof setTimeout): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	actualTimer(resolve, 0);
	return promise;
}

function loseReport(
	manager: AsyncJobManager,
	id: string,
	text: string,
	owner = ownerId,
	agentId = "Child",
): { id: string; registration: string | undefined } {
	const jobId = manager.publishCompleted(
		"task",
		"lost report",
		{ text },
		{ id, agentId, ownerId: owner, ownerConversation: { instanceId: "owner-conversation" } },
	);
	const ref = { id: jobId, registration: manager.getJob(jobId)?.registration };
	const report = manager.claimResult(ref, { route: "report", instanceId: undefined, holdsEntry: undefined });
	if (!report.won) throw new Error(`setup: the report of ${id} took no claim: ${report.reason}`);
	report.settle(false);
	return ref;
}

async function until(actualTimer: typeof setTimeout, done: () => boolean, what: string): Promise<void> {
	await withTimeout(
		(async () => {
			while (!done()) await nextTurn(actualTimer);
		})(),
		30_000,
		what,
	);
}

function takeAll(owner: string, from?: string): string[] {
	const bodies: string[] = [];
	for (;;) {
		const message = IrcBus.global().take(owner, from);
		if (!message) break;
		bodies.push(message.body);
	}
	return bodies;
}

function names(body: string, id: string): boolean {
	return new RegExp(`\\b${id}\\b`).test(body);
}

/** Owners that admit nothing but what `admits` names, and a main session; records what each mailbox kept. */
function ownersThatAdmitNothing(ids: string[]): {
	kept: { to: string; from: string; body: string }[];
	sessions: Map<string, RowSession["live"]>;
	warned: () => number;
	admits: Set<string>;
} {
	const registry = AgentRegistry.global();
	const sessions = new Map<string, RowSession["live"]>();
	const admits = new Set<string>();
	let warnings = 0;
	for (const id of [...ids, MAIN_AGENT_ID]) {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		if (id !== MAIN_AGENT_ID) {
			vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
				if (admits.has(message.from)) return "injected";
				throw new Error("admits nothing");
			});
		}
		const emit = live.emitIrcRelayObservation.bind(live);
		vi.spyOn(live, "emitIrcRelayObservation").mockImplementation(record => {
			if (record.customType === UNTOLD_LOSSES_MESSAGE_TYPE) warnings++;
			emit(record);
		});
		registry.register({ id, kind: "main", displayName: id, status: "idle", session: live });
		sessions.set(id, live);
	}
	const kept: { to: string; from: string; body: string }[] = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (...args) => {
		const receipt = await send(...args);
		if (receipt.kept) kept.push({ to: args[0].to, from: args[0].from, body: args[0].body });
		return receipt;
	});
	return { kept, sessions, warned: () => warnings, admits };
}

async function peerTraffic(sequence: number): Promise<void> {
	for (let n = 0; n < mailboxCap; n++) {
		const receipt = await IrcBus.global().send({ from: "Peer", to: ownerId, body: `traffic ${sequence} ${n}` });
		if (!receipt.kept) throw new Error(`setup: traffic ${sequence} ${n} was not kept in the recipient's mailbox`);
	}
}

type Reach =
	| "sink"
	| "snapshot"
	| "wait-tool"
	| "eval"
	| "vibe-again"
	| "workpool"
	| "report"
	| "notice"
	| "text-report"
	| "text-report-direct"
	| "text-report-unread"
	| "none";

function publishLater(manager: AsyncJobManager, id = "reach-later"): { id: string; registration: string | undefined } {
	manager.publishCompleted("task", "a later job", { text: "later" }, { id, agentId: "Other", ownerId });
	return { id, registration: manager.getJob(id)?.registration };
}

async function exhaustThenReach(reach: Reach) {
	const manager = new AsyncJobManager({ retentionMs: 45_000, retainedArtifactsCleanupGraceMs: 0 });
	const { kept, sessions, warned, admits } = ownersThatAdmitNothing([ownerId, fillerOwner]);
	const live = sessions.get(ownerId)!;
	const actualTimer = globalThis.setTimeout;
	const count = () =>
		kept.filter(k => k.to === ownerId && names(k.body, "reach-lost") && k.body.includes("no longer keep")).length;
	try {
		// A vibe session's claim, taken before the loss: its later `wait()` reads the claim again.
		const vibeRef = reach === "vibe-again" ? publishLater(manager, "reach-vibe") : undefined;
		const vibe = { route: "snapshot" as const, ...viewer, holder: "vibe:reach" };
		if (vibeRef) {
			const first = manager.claimResult(vibeRef, vibe);
			if (!first.won) throw new Error(`setup: the vibe claim lost: ${first.reason}`);
		}
		const ref = loseReport(manager, "reach-lost", "result to withdraw");
		await until(actualTimer, () => kept.some(k => k.to === ownerId && names(k.body, ref.id)), "setup: promise");
		for (let n = 0; n < budget; n++) loseReport(manager, `reach-fill-${n}`, "filler", fillerOwner, "Filler");
		await until(actualTimer, () => count() === 1, "setup: the first withdrawal was never kept");
		for (let drop = 1; drop <= 4; drop++) {
			await peerTraffic(drop);
			if (drop < 4) await until(actualTimer, () => count() === drop + 1, `setup: resend ${drop} never kept`);
		}
		for (let n = 0; n < 5; n++) await nextTurn(actualTimer);
		if (warned() === 0) throw new Error("setup: the person was never warned");
		if (takeAll(ownerId).some(body => body.includes("no longer keep"))) {
			throw new Error("setup: the owner still has a copy of the withdrawal");
		}
		const sentBeforeReach = count();
		let reached: unknown;
		if (reach === "sink") {
			const delivered = Promise.withResolvers<void>();
			const release = manager.registerDeliverySink(ownerId, jobId => {
				if (jobId === "reach-later") delivered.resolve();
			});
			try {
				publishLater(manager);
				await withTimeout(delivered.promise, 10_000, "setup: the later result never reached the sink");
				reached = true;
				for (let n = 0; n < 10; n++) await nextTurn(actualTimer);
			} finally {
				release();
			}
		} else if (reach === "snapshot" || reach === "eval") {
			const later = publishLater(manager);
			const claim = manager.claimResult(later, {
				route: "snapshot",
				...viewer,
				...(reach === "eval" ? { holder: `eval:${ownerId}` } : {}),
			});
			reached = claim.won ? claim.payload.text : claim.reason;
		} else if (reach === "vibe-again") {
			const again = manager.claimResult(vibeRef!, vibe);
			reached = again.won ? again.payload.text : again.reason;
		} else if (reach === "wait-tool") {
			publishLater(manager);
			const tool = new WaitTool({
				cwd: rows.dir,
				hasUI: false,
				taskDepth: 0,
				settings: Settings.isolated({ "launch.enabled": false }),
				getAgentId: () => ownerId,
				getAgentSession: () => live,
				getSessionFile: () => null,
				asyncJobManager: manager,
				agentRegistry: AgentRegistry.global(),
			} as unknown as ToolSession);
			const result = await tool.execute("reach-wait", {});
			reached = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		} else if (reach === "workpool") {
			publishLater(manager);
			reached = manager.consumeJobResults(["reach-later"]);
		} else if (reach === "report") {
			const later = publishLater(manager);
			const claim = manager.claimResult(later, { route: "report", instanceId: undefined, holdsEntry: undefined });
			if (!claim.won) throw new Error(`setup: the report claim lost: ${claim.reason}`);
			claim.settle(true);
			reached = manager.resultClaimHolder(later.id);
		} else if (reach === "notice") {
			loseReport(manager, "reach-note", "noted", ownerId, "Noter");
			await until(
				actualTimer,
				() => kept.some(k => k.to === ownerId && k.from === "Noter" && names(k.body, "reach-note")),
				"setup: the notice of reach-note was never kept",
			);
			reached = IrcBus.global().take(ownerId, "Noter")?.body.includes("reach-note") ?? false;
		} else if (reach === "text-report" || reach === "text-report-unread") {
			await sendUnconfirmedOwnerReport("Texter", ownerId, "REACH-PLAIN-REPORT", {
				reached: () => manager.ownerReached(ownerId),
			});
			reached =
				reach === "text-report"
					? (IrcBus.global().take(ownerId, "Texter")?.body.includes("REACH-PLAIN-REPORT") ?? false)
					: kept.some(k => k.to === ownerId && k.from === "Texter");
		} else if (reach === "text-report-direct") {
			// The owner's session takes the report itself: nothing is kept for a later read.
			admits.add("Texter");
			await sendUnconfirmedOwnerReport("Texter", ownerId, "REACH-PLAIN-REPORT", {
				reached: () => manager.ownerReached(ownerId),
			});
			reached = !kept.some(k => k.to === ownerId && k.from === "Texter");
		}
		for (let n = 0; n < 10; n++) await nextTurn(actualTimer);
		const unread = takeAll(ownerId);
		return {
			sentBeforeReach,
			reached,
			result: manager.inspectResult(ref, viewer).visible ? "readable" : "gone",
			ownerTold: unread.some(body => body.includes("no longer keep") && names(body, ref.id)),
		};
	} finally {
		vi.restoreAllMocks();
		await manager.dispose();
	}
}

const reachedBy: Record<Exclude<Reach, "none" | "text-report-unread">, unknown> = {
	sink: true,
	snapshot: "later",
	"wait-tool": expect.stringContaining("later"),
	eval: "later",
	"vibe-again": "later",
	workpool: 1,
	report: "reported",
	notice: true,
	"text-report": true,
	"text-report-direct": true,
};

for (const [reach, expected] of Object.entries(reachedBy)) {
	test(`after every resend is dropped, the owner reached by ${reach} is told again`, async () => {
		expect(await exhaustThenReach(reach as Reach)).toEqual({
			sentBeforeReach: 4,
			reached: expected,
			result: "gone",
			ownerTold: true,
		});
	}, 60_000);
}

test("after every resend is dropped, nothing reaching the owner says nothing more (control)", async () => {
	expect(await exhaustThenReach("none")).toEqual({
		sentBeforeReach: 4,
		reached: undefined,
		result: "gone",
		ownerTold: false,
	});
}, 60_000);

test("a text-only report the owner never reads says nothing more (control)", async () => {
	expect(await exhaustThenReach("text-report-unread")).toEqual({
		sentBeforeReach: 4,
		reached: true,
		result: "gone",
		ownerTold: false,
	});
}, 60_000);
