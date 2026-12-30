/**
 * An owner report and its lost-report notice that the owner's session refused while it changed conversation, on the
 * held path: the bus holds an earlier message for the owner after a route stop (`IrcBus.holdUndelivered`), so a send
 * to it is written to its transcript as held (`AgentSession.holdIrcMessages`) instead of delivered. Each is refused
 * with the change's reason (`transitionRefusalReason`), sent again once the change ends, and held; the bus's replay
 * then gives it to the owner once. A held report or notice whose replay meets the change is held again, and reaches
 * the owner once after the change rolls back. Controls: the same send and replay with no change open.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { IrcBus, isInstanceChangedRefusal, transitionRefusalReason } from "@oh-my-pi/pi-coding-agent/irc/bus";
import {
	conversationOf,
	sendLostOwnerReportNotice,
	sendUnconfirmedOwnerReport,
} from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ircRecordsForModel } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { isRecord, withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-held-transition" });

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const OWNER = "HeldOwner";
const REPORTER = "HeldReporter";
const PLANTER = "HeldPlanter";
const REPORT = "HELD-PATH-REPORT-3391";
const JOB = "held-path-job-7215";
const ROLLBACK = "Error: disk failed";
/** The words a session gave before the fix for a held write during a change, though it was not replaced. */
const NOT_REPLACED = "replaced before it reached the transcript";

type Sent = "report" | "notice";
type Change = "/new" | "/clear";

/** The owner: an idle top-level session of its own. */
function owner(): AgentSession {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: OWNER, agentKind: "main" },
		answer: () => ({ content: ["owner acknowledges"] }),
	});
	AgentRegistry.global().register({ id: OWNER, kind: "main", displayName: OWNER, status: "idle", session: live });
	return live;
}

/** The bus holds one earlier message for the owner, as after a route stop that handed it back (an hour's cooldown). */
function plantHeld(live: AgentSession): void {
	IrcBus.global().holdUndelivered(
		OWNER,
		[{ id: `held-${Bun.randomUUIDv7()}`, from: PLANTER, to: OWNER, body: "an earlier message", ts: Date.now() }],
		{
			retryAtMs: Date.now() + 3_600_000,
			reason: "model cooling (test)",
			conversation: live.sessionManager.getSessionId(),
		},
	);
}

/** The reporter's sends to the owner, each receipt as it comes, and the first one's. */
function spySends() {
	const bus = IrcBus.global();
	const sends: Promise<IrcDeliveryReceipt>[] = [];
	const first = Promise.withResolvers<IrcDeliveryReceipt>();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((message, signal, onKept) => {
		const receipt = send(message, signal, onKept);
		if (message.from === REPORTER && message.to === OWNER && sends.push(receipt) === 1) {
			void receipt.then(first.resolve, first.reject);
		}
		return receipt;
	});
	return { sends, first };
}

/** What the reporter sends to the owner: an owner report, or the notice that a report of job {@link JOB} was lost. */
function send(sent: Sent, live: AgentSession): Promise<unknown> {
	const conversation = conversationOf(live)!;
	if (sent === "report") return sendUnconfirmedOwnerReport(REPORTER, OWNER, REPORT, { conversation });
	return sendLostOwnerReportNotice(REPORTER, { ownerId: OWNER, conversation }, JOB).done;
}

/** How many records of what the reporter sent the owner's model reads now. */
function inModelView(live: AgentSession, sent: Sent): number {
	const needle = sent === "report" ? REPORT : JOB;
	return ircRecordsForModel(live.agent.state.messages, IrcBus.global().heldEpoch()).filter(
		message =>
			message.role === "custom" &&
			isRecord(message.details) &&
			message.details.from === REPORTER &&
			String(message.details.message ?? "").includes(needle),
	).length;
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await Bun.sleep(20);
	}
	return check();
}

/**
 * Opens `change` in the owner's session and holds it open: a `/new` at its flush (it then fails at its new file and
 * rolls back), a `/clear` after its memory step (it then goes on and commits). `finish` lets it go on and resolves
 * how it ended.
 */
async function openChange(live: AgentSession, change: Change) {
	const reached = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	rows.onCleanup(() => proceed.resolve());
	let ending: Promise<string>;
	if (change === "/new") {
		const flush = live.sessionManager.flush.bind(live.sessionManager);
		let armed = true;
		vi.spyOn(live.sessionManager, "flush").mockImplementation(async () => {
			if (armed) {
				armed = false;
				reached.resolve();
				await proceed.promise;
			}
			return flush();
		});
		vi.spyOn(live.sessionManager as SessionManager, "newSession").mockRejectedValueOnce(new Error("disk failed"));
		ending = live.newSession().then(
			committed => (committed ? "committed" : "declined"),
			(error: unknown) => String(error),
		);
	} else {
		const reset = SessionMemory.prototype.resetContextForNewTranscript;
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
			async function (this: SessionMemory) {
				await reset.call(this);
				reached.resolve();
				await proceed.promise;
			},
		);
		ending = live.resetSessionContext().then(
			() => "cleared",
			(error: unknown) => String(error),
		);
	}
	await withTimeout(reached.promise, 5_000, `the ${change} did not open`);
	return {
		finish: () => {
			proceed.resolve();
			return withTimeout(ending, 5_000, `the ${change} did not end`);
		},
	};
}

/**
 * With a message held for the owner, the reporter sends `sent` while `change` is open in the owner's session (or
 * with none, when `change` is undefined). Once it settles, the bus replays what it holds, as at the stop's end.
 */
async function sentDuringChange(sent: Sent, change: Change | undefined) {
	const live = owner();
	plantHeld(live);
	const bus = IrcBus.global() as IrcBus;
	const { sends, first } = spySends();
	const open = change ? await openChange(live, change) : undefined;
	const sending = send(sent, live);
	const firstReceipt = await withTimeout(first.promise, 5_000, "nothing was sent");
	const ended = open ? await open.finish() : "no change";
	await withTimeout(sending, 10_000, "the send did not settle");
	const outcomes = (await Promise.all(sends)).map(receipt => receipt.outcome);
	const heldBeforeReplay = bus.hasPendingDeliveries(OWNER);
	bus.deliverHeld(OWNER);
	await until(() => inModelView(live, sent) > 0, 5_000);
	await withTimeout(live.waitForIdle(), 10_000, "the owner did not finish");
	// Nothing signals that no second copy is coming: give one the time a turn takes.
	await Bun.sleep(300);
	return {
		ended,
		firstError: firstReceipt.error ?? null,
		firstRecognised: isInstanceChangedRefusal(firstReceipt),
		outcomes,
		heldBeforeReplay,
		inModelView: inModelView(live, sent),
		stillHeld: bus.hasPendingDeliveries(OWNER),
	};
}

/**
 * With a message held for the owner, the reporter's `sent` is held too; then the bus replays what it holds while a
 * `/new` is open in the owner's session (or with none, when `duringNew` is false), and the `/new` rolls back.
 */
async function heldReplay(sent: Sent, duringNew: boolean) {
	const live = owner();
	plantHeld(live);
	const bus = IrcBus.global() as IrcBus;
	const { sends } = spySends();
	await withTimeout(send(sent, live), 10_000, "the send did not settle");
	const heldOutcome = (await Promise.all(sends)).map(receipt => receipt.outcome);
	let ended = "no change";
	let refusedWith: string | null = null;
	if (duringNew) {
		const open = await openChange(live, "/new");
		// The replay meets the open change: the session refuses a replayed message, with the change's reason.
		const refused = Promise.withResolvers<string>();
		const deliver = live.deliverIrcMessage.bind(live);
		vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
			const delivery = await deliver(message);
			if (typeof delivery === "object") refused.resolve(delivery.refused);
			return delivery;
		});
		bus.deliverHeld(OWNER);
		refusedWith = await withTimeout(refused.promise, 3_000, "the replay did not meet the open /new");
		ended = await open.finish();
	} else {
		bus.deliverHeld(OWNER);
	}
	await until(() => inModelView(live, sent) > 0 && !bus.hasPendingDeliveries(OWNER), 5_000);
	await withTimeout(live.waitForIdle(), 10_000, "the owner did not finish");
	// Nothing signals that no second copy is coming: give one the time a turn takes.
	await Bun.sleep(300);
	return {
		heldOutcome,
		ended,
		refusedWith,
		inModelView: inModelView(live, sent),
		stillHeld: bus.hasPendingDeliveries(OWNER),
	};
}

describe("a send to an owner the bus holds messages for, refused while the owner changes conversation", () => {
	for (const sent of ["report", "notice"] as const) {
		it(`control: the ${sent} outside any change is held, and the replay gives it to the owner once`, async () => {
			const run = await sentDuringChange(sent, undefined);
			const report = JSON.stringify(run);
			expect(run.outcomes, report).toEqual(["held"]);
			expect({ inModelView: run.inModelView, stillHeld: run.stillHeld }, report).toEqual({
				inModelView: 1,
				stillHeld: false,
			});
		}, 40_000);

		it(`sends the ${sent} a /new refused again once the /new rolls back, and the replay gives it to the owner once`, async () => {
			const run = await sentDuringChange(sent, "/new");
			const report = JSON.stringify(run);
			expect(run.ended, report).toBe(ROLLBACK);
			// The refusal names the change, a send again gets past it, and it does not say the session was replaced.
			expect(run.firstError ?? "", report).toContain(transitionRefusalReason("a /new"));
			expect(run.firstError ?? "", report).not.toContain(NOT_REPLACED);
			expect(run.firstRecognised, report).toBe(true);
			expect(run.outcomes, report).toEqual(["failed", "held"]);
			expect(run.heldBeforeReplay, report).toBe(true);
			expect({ inModelView: run.inModelView, stillHeld: run.stillHeld }, report).toEqual({
				inModelView: 1,
				stillHeld: false,
			});
		}, 40_000);
	}

	it("sends the report a /clear refused again once the /clear ends, and the replay gives it to the owner once", async () => {
		const run = await sentDuringChange("report", "/clear");
		const report = JSON.stringify(run);
		expect(run.ended, report).toBe("cleared");
		expect(run.firstError ?? "", report).toContain(transitionRefusalReason("a /clear"));
		expect(run.firstRecognised, report).toBe(true);
		expect(run.outcomes, report).toEqual(["failed", "held"]);
		expect({ inModelView: run.inModelView, stillHeld: run.stillHeld }, report).toEqual({
			inModelView: 1,
			stillHeld: false,
		});
	}, 40_000);
});

describe("a held send whose replay meets the owner's change of conversation", () => {
	for (const sent of ["report", "notice"] as const) {
		it(`control: the held ${sent}'s replay with no change open gives it to the owner once`, async () => {
			const run = await heldReplay(sent, false);
			const report = JSON.stringify(run);
			expect(run.heldOutcome, report).toEqual(["held"]);
			expect({ inModelView: run.inModelView, stillHeld: run.stillHeld }, report).toEqual({
				inModelView: 1,
				stillHeld: false,
			});
		}, 40_000);

		it(`R3: holds the ${sent} again while the /new is open, and gives it to the owner once after it rolls back`, async () => {
			const run = await heldReplay(sent, true);
			const report = JSON.stringify(run);
			expect(run.heldOutcome, report).toEqual(["held"]);
			expect(run.ended, report).toBe(ROLLBACK);
			expect(run.refusedWith ?? "", report).toContain(transitionRefusalReason("a /new"));
			expect({ inModelView: run.inModelView, stillHeld: run.stillHeld }, report).toEqual({
				inModelView: 1,
				stillHeld: false,
			});
		}, 40_000);
	}
});
