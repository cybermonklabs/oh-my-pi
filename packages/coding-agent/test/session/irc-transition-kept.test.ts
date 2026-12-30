/**
 * IRC (`agent://`) wakes that wait across a session transition, and the warning a dropped one leaves.
 *
 * The sender's `deliverIrcMessage` has already answered "woken" when the session later drops the record, and an IRC
 * record carries no delivery receipt, so the log is the only trace of a drop.
 *
 * - A reload keeps the session, and the design keeps what waits in it: "A reload delivers what waited before it as
 *   well" (docs/session-switching-and-recent-listing.md).
 * - `/clear` keeps a peer's wake that waits on a wake hold, not on the cleared transcript.
 * - What a transition drops on purpose (`/new`, a switch), or a dispose, is dropped with one warning that names the
 *   reason and the message ids.
 *
 * Each `it.each` holds the controls next to the case it guards. "delivered" means one model request, one entry of the
 * live context and one entry of the session file carry the marker.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { logger } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
// A namespace import, so the file loads where the warning does not exist yet and each row fails on its own there.
import * as ircBridge from "../../src/session/irc-bridge";
import { convertToLlm } from "../../src/session/messages";
import { SessionMaintenance } from "../../src/session/session-maintenance";
import { SessionManager } from "../../src/session/session-manager";
import { useSessionHarness } from "../helpers/agent-session-8";

const DELIVERED = { requests: 1, live: 1, stored: 1 };
const LOST = { requests: 0, live: 0, stored: 0 };
/** The receipt error texts the session discards IRC records with (agent-session.ts). */
const REPLACED = "The session was replaced before the message was delivered";
const DISPOSED = "Session disposed before the records reached it";

/** A point the code under test parks at until the test opens it. */
function hold() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		pass: async (): Promise<void> => {
			reached.resolve();
			await release.promise;
		},
		open: () => release.resolve(),
	};
}

/** How many model requests since `from`, live context entries and session file entries carry `marker`. */
function reach(session: AgentSession, manager: SessionManager, mock: MockModel, from: number, marker: string) {
	const carries = (value: unknown): boolean => JSON.stringify(value).includes(marker);
	return {
		requests: mock.calls.slice(from).filter(call => carries(call.context.messages)).length,
		live: session.agent.state.messages.filter((message: AgentMessage) => carries(message)).length,
		stored: manager.getEntries().filter(entry => carries(entry)).length,
	};
}

/** Lists the fields of each IRC discard warning logged from now on. */
function watchDiscards(): () => unknown[] {
	const warn = vi.spyOn(logger, "warn");
	return () =>
		warn.mock.calls.filter(([message]) => message === ircBridge.IRC_DISCARDED_MESSAGE).map(([, fields]) => fields);
}

/**
 * Waits until no IRC wake is parked, queued or held and the session is idle; gives up after 10 s. It polls: the code
 * under test runs its own 1 s idle delivery window on the real clock, and `subscribeWakeState` does not fire on every
 * change of `ircWakesPending` (a drained queue sends no notice).
 */
async function settle(session: AgentSession): Promise<void> {
	for (let tick = 0; tick < 1000 && session.ircWakesPending; tick++) await Bun.sleep(10);
	await session.waitForIdle();
	await session.waitForIdle();
}

/**
 * Parks the wake of the IRC message that carries `marker` behind a compaction, in `#parkedIrcWakes`. The idle delivery
 * window's own check sees no compaction. The wake's check runs in the same step as the window's drain of the records,
 * and sees one until `release`. A microtask disarms the hold, so no later caller parks.
 */
function parkWakeBehindCompaction(marker: string) {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let armed = false;
	let held = false;
	let bridge: ircBridge.IrcBridge | undefined;
	const drain = ircBridge.IrcBridge.prototype.drainIdleWakes;
	vi.spyOn(ircBridge.IrcBridge.prototype, "drainIdleWakes").mockImplementation(function (this: ircBridge.IrcBridge) {
		const records = drain.call(this);
		if (!held && JSON.stringify(records).includes(marker)) {
			bridge = this;
			armed = true;
			queueMicrotask(() => {
				armed = false;
			});
		}
		return records;
	});
	const wait = SessionMaintenance.prototype.waitForContextReplacement;
	vi.spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(function (
		this: SessionMaintenance,
	) {
		if (!armed) return wait.call(this);
		armed = false;
		held = true;
		reached.resolve();
		return released.promise;
	});
	return { reached: reached.promise, release: () => released.resolve(), bridge: () => bridge };
}

/** Stops the next flush of `manager` (a reload's step before its reset point) until `release`. */
function stallFlush(manager: SessionManager) {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const flush = manager.flush.bind(manager);
	vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
		reached.resolve();
		await released.promise;
		return flush();
	});
	return { reached: reached.promise, release: () => released.resolve() };
}

describe("IRC wakes held across a transition", () => {
	const harness = useSessionHarness();

	/** A stored session with one answered turn, "first". */
	async function answeredSession(name: string) {
		const manager = SessionManager.create(
			harness.cwd,
			path.join(harness.cwd, `sessions-${name.replaceAll(" ", "-")}`),
		);
		const { session, mock } = harness.create({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: { handler: { content: ["answer"] } },
		});
		await session.prompt("first");
		await session.waitForIdle();
		await manager.flush();
		return { manager, session, mock, calls: mock.calls.length };
	}

	const deliver = (session: AgentSession, body: string, to = "Main") =>
		session.deliverIrcMessage({ id: `irc-${body}`, from: "Peer", to, body, ts: Date.now() });

	// A reload raises the session generation and keeps it. The wake parked behind a compaction checks that generation
	// once the compaction ends; if this regresses, it discards the record although the session goes on.
	it.each([
		["compaction, no reload", true, false],
		["reload, wake queued in the idle window", false, true],
		["compaction and reload", true, true],
	] as const)(
		"delivers a peer message whose wake waits out a compaction: %s",
		async (name, compaction, reload) => {
			const marker = `PARKED_${name.replaceAll(/[^a-z]/gi, "_").toUpperCase()}`;
			const { manager, session, mock, calls } = await answeredSession(`parked ${name}`);
			const discards = watchDiscards();
			const parked = compaction ? parkWakeBehindCompaction(marker) : undefined;
			expect(await deliver(session, marker)).toBe("woken");
			if (parked) {
				await parked.reached;
				// The record is in no IRC queue: only the compaction wait holds it.
				expect(parked.bridge()?.hasPending()).toBe(false);
				expect(session.ircWakesPending).toBe(true);
			}
			if (reload) {
				const { reached, release } = stallFlush(manager);
				const reloaded = session.reload();
				await reached;
				// The compaction ends while the reload runs, as a reload's abort ends a real one.
				parked?.release();
				release();
				await reloaded;
			} else parked?.release();
			await settle(session);
			await manager.flush();
			expect({ reach: reach(session, manager, mock, calls, marker), discards: discards() }).toEqual({
				reach: DELIVERED,
				discards: [],
			});
		},
		30_000,
	);

	// A wake taken from the queues waits for a work-pool yield change before it starts its turn. If this regresses, a
	// reload's raised generation discards the record there.
	it.each([
		["no reload", false],
		["reload", true],
	] as const)(
		"delivers a peer message whose wake waits for a work-pool yield change: %s",
		async (name, reload) => {
			const marker = `IN_FLIGHT_${name.replaceAll(/[^a-z]/gi, "_").toUpperCase()}`;
			const { manager, session, mock, calls } = await answeredSession(`in flight ${name}`);
			const discards = watchDiscards();
			const workPoolYield = hold();
			const yieldWait = vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(workPoolYield.pass);
			expect(await deliver(session, marker)).toBe("woken");
			await workPoolYield.reached;
			expect(yieldWait).toHaveBeenCalledTimes(1);
			if (reload) {
				// Opened while the reload loads the file again, after its reset point.
				const load = manager.setSessionFile.bind(manager);
				vi.spyOn(manager, "setSessionFile").mockImplementationOnce(async (file, options) => {
					workPoolYield.open();
					return load(file, options);
				});
				await session.reload();
			} else workPoolYield.open();
			await settle(session);
			await manager.flush();
			expect({ reach: reach(session, manager, mock, calls, marker), discards: discards() }).toEqual({
				reach: DELIVERED,
				discards: [],
			});
		},
		30_000,
	);

	// A reload keeps only the session it reloads: a wake that waited since before a /new stays with the session that
	// /new left. If this regresses, the reload rebinds it and the new session answers the old one's message.
	it("drops with a warning a waiting wake's message that a /new left, though a reload follows", async () => {
		const marker = "IN_FLIGHT_NEW_THEN_RELOAD";
		const { session, mock, calls } = await answeredSession("in flight new then reload");
		const discards = watchDiscards();
		const workPoolYield = hold();
		vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(workPoolYield.pass);
		expect(await deliver(session, marker)).toBe("woken");
		await workPoolYield.reached;
		expect(await session.newSession()).toBe(true);
		await session.reload();
		workPoolYield.open();
		await settle(session);
		await session.sessionManager.flush();
		expect({ reach: reach(session, session.sessionManager, mock, calls, marker), discards: discards() }).toEqual({
			reach: LOST,
			discards: [{ reason: REPLACED, ids: [`irc-${marker}`] }],
		});
	}, 30_000);

	// A subagent's peer message under a wake hold waits as a deferred wake, which /clear keeps. If this regresses, a
	// wake that met a compaction first is discarded by /clear's raised generation.
	it.each([
		["compaction, no /clear", true, false],
		["/clear, no compaction", false, true],
		["compaction and /clear", true, true],
	] as const)(
		"delivers a peer's message held under a wake hold: %s",
		async (name, compaction, clear) => {
			const marker = `HELD_${name.replaceAll(/[^a-z]/gi, "_").toUpperCase()}`;
			AgentRegistry.global().register({
				id: "Sub",
				displayName: "Sub",
				kind: "sub",
				parentId: "Main",
				session: null,
			});
			try {
				const { manager, session, mock, calls } = await answeredSession(`held ${name}`);
				const discards = watchDiscards();
				const releaseHold = session.holdIrcWakes();
				const parked = compaction ? parkWakeBehindCompaction(marker) : undefined;
				const deferred = Promise.withResolvers<void>();
				const queueDeferred = ircBridge.IrcBridge.prototype.queueDeferredWake;
				vi.spyOn(ircBridge.IrcBridge.prototype, "queueDeferredWake").mockImplementation(function (
					this: ircBridge.IrcBridge,
					records: AgentMessage[],
				) {
					queueDeferred.call(this, records);
					if (JSON.stringify(records).includes(marker)) deferred.resolve();
				});
				expect(await deliver(session, marker, "Sub")).toBe("woken");
				if (parked) {
					await parked.reached;
					expect(parked.bridge()?.hasPending()).toBe(false);
				} else await deferred.promise;
				if (clear) expect(await session.resetSessionContext()).toBeDefined();
				parked?.release();
				releaseHold();
				await settle(session);
				await manager.flush();
				expect({ reach: reach(session, manager, mock, calls, marker), discards: discards() }).toEqual({
					reach: DELIVERED,
					discards: [],
				});
			} finally {
				AgentRegistry.resetGlobalForTests();
			}
		},
		30_000,
	);

	describe("drop warnings", () => {
		it("warns once of a message that /new drops from the idle delivery window", async () => {
			const marker = "DROPPED_BY_NEW";
			const { session, mock, calls } = await answeredSession("dropped by new");
			const discards = watchDiscards();
			expect(await deliver(session, marker)).toBe("woken");
			expect(await session.newSession()).toBe(true);
			await settle(session);
			await session.sessionManager.flush();
			expect({ reach: reach(session, session.sessionManager, mock, calls, marker), discards: discards() }).toEqual({
				reach: LOST,
				discards: [{ reason: REPLACED, ids: [`irc-${marker}`] }],
			});
		}, 30_000);

		it("writes no warning for a message it delivers", async () => {
			const marker = "DELIVERED_NO_WARNING";
			const { manager, session, mock, calls } = await answeredSession("delivered no warning");
			const discards = watchDiscards();
			expect(await deliver(session, marker)).toBe("woken");
			await settle(session);
			await manager.flush();
			expect({ reach: reach(session, manager, mock, calls, marker), discards: discards() }).toEqual({
				reach: DELIVERED,
				discards: [],
			});
		}, 30_000);

		// The wake decides once the compaction ends. A disposed session takes no turn, and a paused queue drain would
		// otherwise queue the records where no turn of that session takes them.
		it.each([
			["the queue drain runs", false],
			["the queue drain is paused", true],
		] as const)(
			"warns of the message of a parked wake that a dispose drops while %s",
			async (name, paused) => {
				const marker = `DROPPED_BY_DISPOSE_${paused ? "PAUSED" : "RUNNING"}`;
				const { session } = await answeredSession(`dropped by dispose ${name}`);
				const discards = watchDiscards();
				const parked = parkWakeBehindCompaction(marker);
				const queueAside = vi.spyOn(ircBridge.IrcBridge.prototype, "queueAside");
				const queued = () => queueAside.mock.calls.some(([records]) => JSON.stringify(records).includes(marker));
				expect(await deliver(session, marker)).toBe("woken");
				await parked.reached;
				session.beginDispose();
				const decided = async (): Promise<void> => {
					parked.release();
					for (let tick = 0; tick < 100 && discards().length === 0 && !queued(); tick++) await Bun.sleep(10);
				};
				if (paused) await session.withQueueDrainPaused(decided);
				else await decided();
				expect({ queued: queued(), discards: discards() }).toEqual({
					queued: false,
					discards: [{ reason: DISPOSED, ids: [`irc-${marker}`] }],
				});
			},
			30_000,
		);

		// The loop writes a turn's input as the turn starts: a turn that fails before then drops it, one that fails after
		// has already written it.
		it.each([
			["before", false],
			["after", true],
		] as const)(
			"warns only of the messages a failed wake turn did not write: it fails %s writing them",
			async (when, written) => {
				const marker = `FAILED_${when.toUpperCase()}_WRITING`;
				const failure = "The wake turn failed on purpose";
				const { manager, session, mock, calls } = await answeredSession(`failed ${when} writing`);
				const discards = watchDiscards();
				const prompt = session.agent.prompt.bind(session.agent);
				vi.spyOn(session.agent, "prompt").mockImplementationOnce(async message => {
					if (written) await prompt(message as AgentMessage[]);
					throw new Error(failure);
				});
				expect(await deliver(session, marker)).toBe("woken");
				await settle(session);
				await manager.flush();
				expect({ reach: reach(session, manager, mock, calls, marker), discards: discards() }).toEqual(
					written
						? { reach: DELIVERED, discards: [] }
						: { reach: LOST, discards: [{ reason: failure, ids: [`irc-${marker}`] }] },
				);
			},
			30_000,
		);
	});
});

describe("logIrcDiscard", () => {
	const message = (customType: string, id: string) =>
		({ role: "custom", customType, content: id, display: true, details: { id }, timestamp: 0 }) as AgentMessage;
	const user = { role: "user", content: "typed", timestamp: 0 } as AgentMessage;

	it("warns once, naming the IRC messages among the records and none of the others", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			ircBridge.logIrcDiscard(
				[message("irc:incoming", "a"), message("note", "n"), user, message("irc:incoming", "b")],
				"why",
			);
			expect(warn.mock.calls).toEqual([[ircBridge.IRC_DISCARDED_MESSAGE, { reason: "why", ids: ["a", "b"] }]]);
		} finally {
			warn.mockRestore();
		}
	});

	it("writes nothing when no IRC message is among the records", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			ircBridge.logIrcDiscard([message("note", "n"), user], "why");
			ircBridge.logIrcDiscard([], "why");
			expect(warn.mock.calls).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});
});
