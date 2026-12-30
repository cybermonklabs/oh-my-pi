/**
 * The walk past a refused route does not wait for the session store's flush.
 *
 * When the process's cooldown guard refuses a call, the turn drops the held reply and goes on on the chain's next
 * model. The drop wrote its discard marker and then awaited the store's `flush()`; live on 2026-12-30 that flush did
 * not settle for 26 to 52 minutes, and the walk to the next model waited as long. The drop now writes the marker in
 * the session's write order and starts the flush without awaiting it.
 *
 * Each row holds the session manager's `flush()` (it settles only when the row releases it) or makes it fail, and
 * records the requests that reached the provider. Every other caller of `discardEntryDurably` still waits for the
 * flush.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { DISCARDED_ENTRY_BRANCH_MARKER, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import {
	lastAssistant,
	OK,
	OPUS_ROUTE,
	type RowSession,
	reopen,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-held-call-no-flush-wait" });

const OPUS_TO_SOL = { [OPUS_ROUTE]: [SOL_ROUTE] };
const WALKS = { "retry.rateLimitWalksChain": true };
const RATE_LIMIT =
	"429 rate_limit_error: This request would exceed your organization's rate limit of 10,000,000 input tokens per minute";
const HOLD_PREFIX = "The route is cooling; no request goes to ";
const DROP_WARNING = "The store did not take the drop of a refused reply";
/** How long a row waits for a request while the flush is held; a passing row waits a fraction of it. */
const HELD_WINDOW_MS = 3_000;
/** How long a row waits for a turn to end once nothing holds it. */
const TURN_BOUND_MS = 20_000;

const dirs: TempDir[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) dir.removeSync();
});

function fileBacked(): SessionManager {
	const dir = TempDir.createSync("@pi-held-call-no-flush-wait-");
	dirs.push(dir);
	return SessionManager.create(dir.join("work"), dir.join("sessions"));
}

/**
 * Resolves `true` when `promise` settles within `ms` of real time, else `false`. A real-time bound on purpose: the
 * fault these rows look for is a wait with no end (a flush that does not settle), which fake timers cannot advance,
 * and the turn's own retry delay runs on the real clock. A passing row waits none of the bound.
 */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const bound = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => bound.resolve(false), ms);
	try {
		return await Promise.race([
			promise.then(
				() => true,
				() => true,
			),
			bound.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Waits until `predicate` holds, polling each 10 ms, at most `ms` of real time (see {@link within}). */
async function until(predicate: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await Bun.sleep(10);
	}
	return predicate();
}

/**
 * Opus's first request is held by the guard: a sibling session cooled Opus while the call retried a 429, and the
 * call ends with the hold's text. `onHeld` runs as the reply is made. Every other request is served.
 */
function heldOnOpus(onHeld: () => void) {
	return (model: Model, attempt: number): MockResponse => {
		if (routeOf(model) !== OPUS_ROUTE || attempt !== 1) return OK;
		const cause = `error: ${RATE_LIMIT}`;
		const untilMs = Date.now() + 60_000;
		rows.registry.suppressSelector(OPUS_ROUTE, untilMs, cause);
		onHeld();
		return { stopReason: "error", errorMessage: modelCooldownHoldMessage(OPUS_ROUTE, untilMs, cause) };
	};
}

/**
 * From `armed()` on, each call of `sessionManager.flush()` waits until `release()`, then flushes. `callers` lists,
 * for each held call, the innermost session frames that asked for it.
 */
function holdFlush(sessionManager: SessionManager) {
	const released = Promise.withResolvers<void>();
	const callers: string[] = [];
	let armed = false;
	const flush = sessionManager.flush.bind(sessionManager);
	vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
		if (armed) {
			const frames = (new Error().stack ?? "").split("\n").filter(line => line.includes("/src/session/"));
			callers.push(
				frames
					.slice(0, 3)
					.map(line => line.trim().replace(/^at /, ""))
					.join(" < "),
			);
			await released.promise;
		}
		return flush();
	});
	return {
		arm: () => {
			armed = true;
		},
		release: () => released.resolve(),
		callers,
	};
}

/** The ids of the stored replies whose error text starts with `prefix`, on the branch or off it. */
function storedFailures(sessionManager: SessionManager, prefix: string): string[] {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.errorMessage?.startsWith(prefix) === true
				? [entry.id]
				: [],
		);
}

/** The entry a discard marker names (`details.discardedEntryId`), or undefined for any other entry. */
function discardedIdOf(entry: SessionEntry): string | undefined {
	if (entry.type !== "branch_summary") return undefined;
	const details: unknown = entry.details;
	if (typeof details !== "object" || details === null) return undefined;
	if (!("kind" in details) || details.kind !== DISCARDED_ENTRY_BRANCH_MARKER) return undefined;
	return "discardedEntryId" in details && typeof details.discardedEntryId === "string"
		? details.discardedEntryId
		: undefined;
}

/** One line per row in the log: what the turn sent, and when. */
function report(name: string, row: RowSession, extra: Record<string, unknown>): void {
	console.log(`ROW ${name} ${JSON.stringify({ requests: routesOf(row.requests), ...extra })}`);
}

/** An assistant reply with no content, as a provider's empty stop ends. */
const EMPTY_STOP: MockResponse = { content: [] };

describe("the walk past a refused route does not wait for the store's flush", () => {
	it("asks Sol while the flush of the held reply's drop has not settled, then ends as before", async () => {
		const sessionManager = SessionManager.inMemory();
		const hold = holdFlush(sessionManager);
		const row = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: WALKS,
			sessionManager,
			answer: heldOnOpus(hold.arm),
		});

		const running = turn(row.live, "Review this change");
		const askedWhileHeld = await until(() => routesOf(row.requests).includes(SOL_ROUTE), HELD_WINDOW_MS);
		const requestsWhileHeld = routesOf(row.requests);
		hold.release();
		const ended = await within(running, TURN_BOUND_MS);
		report("held-flush-walk", row, { askedWhileHeld, requestsWhileHeld, ended, flushCallers: hold.callers });

		expect(askedWhileHeld).toBe(true);
		expect(ended).toBe(true);
		// The requests the awaited drop sent, once its flush settled: Opus, then Sol.
		expect(routesOf(row.requests)).toEqual([OPUS_ROUTE, SOL_ROUTE]);
		expect(lastAssistant(row.live)?.stopReason).toBe("stop");
		expect(hold.callers.some(caller => caller.includes("dropRefusedTurn"))).toBe(true);
	}, 30_000);

	it("writes the drop's marker to the session file, ahead of Sol's reply, once the flush settles", async () => {
		const sessionManager = fileBacked();
		const hold = holdFlush(sessionManager);
		const row = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: WALKS,
			sessionManager,
			answer: heldOnOpus(hold.arm),
		});

		const running = turn(row.live, "Review this change");
		const askedWhileHeld = await until(() => routesOf(row.requests).includes(SOL_ROUTE), HELD_WINDOW_MS);
		hold.release();
		const ended = await within(running, TURN_BOUND_MS);
		const [held] = storedFailures(sessionManager, HOLD_PREFIX);
		const reopened = await reopen(sessionManager);
		const entries = reopened.getEntries();
		const branch = reopened.getBranchView();
		const markers = held === undefined ? [] : entries.filter(entry => discardedIdOf(entry) === held);
		const markerAt = entries.findIndex(entry => entry.id === markers[0]?.id);
		const heldAt = entries.findIndex(entry => entry.id === held);
		const solAt = entries.findLastIndex(
			entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop",
		);
		report("marker-reaches-file", row, { askedWhileHeld, ended, heldAt, markerAt, solAt, markers: markers.length });

		expect(ended).toBe(true);
		expect(routesOf(row.requests)).toEqual([OPUS_ROUTE, SOL_ROUTE]);
		expect(held).toBeDefined();
		// The file holds held reply, marker, Sol's reply, in that order, and one marker.
		expect(markers).toHaveLength(1);
		expect(heldAt).toBeGreaterThanOrEqual(0);
		expect(markerAt).toBeGreaterThan(heldAt);
		expect(solAt).toBeGreaterThan(markerAt);
		// A reload's branch runs through the marker to Sol's reply, without the held reply.
		const branchIds = branch.map(entry => entry.id);
		expect(branchIds).not.toContain(held);
		expect(branchIds).toContain(markers[0]!.id);
		expect(branchIds.at(-1)).toBe(entries[solAt]!.id);
	}, 30_000);

	it("logs a failed flush of the drop with the session and the reply's entry, as no unhandled rejection", async () => {
		const sessionManager = SessionManager.inMemory();
		const flush = sessionManager.flush.bind(sessionManager);
		let armed = false;
		let failure: Promise<void> | undefined;
		vi.spyOn(sessionManager, "flush").mockImplementation(() => {
			if (armed && failure === undefined) {
				failure = Promise.reject(new Error("ENOSPC: no space left on device"));
				return failure;
			}
			return flush();
		});
		const warn = vi.spyOn(logger, "warn");
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const row = rows.session({
				model: rows.opus,
				chains: OPUS_TO_SOL,
				settings: WALKS,
				sessionManager,
				answer: heldOnOpus(() => {
					armed = true;
				}),
			});

			const ended = await within(
				turn(row.live, "Review this change").catch(() => undefined),
				TURN_BOUND_MS,
			);
			// The drop's handler was attached to the failed flush when the drop asked for it, so it runs before this one.
			await failure?.catch(() => undefined);
			const [held] = storedFailures(sessionManager, HOLD_PREFIX);
			const dropWarnings = warn.mock.calls.filter(([message]) => message === DROP_WARNING);
			report("failed-flush", row, {
				ended,
				failed: failure !== undefined,
				dropWarnings,
				unhandled: unhandled.map(String),
			});

			expect(ended).toBe(true);
			expect(failure).toBeDefined();
			expect(unhandled).toEqual([]);
			expect(dropWarnings).toHaveLength(1);
			expect(dropWarnings[0]![1]).toEqual({
				sessionId: sessionManager.getSessionId(),
				discardedEntryId: held,
				error: "ENOSPC: no space left on device",
			});
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	}, 30_000);
});

describe("every other caller of discardEntryDurably still waits for the store's flush", () => {
	function seeded(): { manager: SessionManager; discardedId: string } {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "prior", timestamp: Date.now() });
		const discardedId = manager.appendMessage({
			role: "assistant",
			content: [],
			api: "mock",
			provider: "mock",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		return { manager, discardedId };
	}

	it("discardEntryDurably settles only after the flush it starts settles", async () => {
		const { manager, discardedId } = seeded();
		const hold = holdFlush(manager);
		hold.arm();

		const discard = manager.discardEntryDurably(discardedId);
		// A discard that did not wait for the flush would settle on this turn's microtasks.
		const turnEnd = Promise.withResolvers<void>();
		setImmediate(turnEnd.resolve);
		await turnEnd.promise;
		const settledWhileHeld = await within(discard, 0);
		const flushesWhileHeld = hold.callers.length;
		hold.release();
		const settledAfter = await within(discard, TURN_BOUND_MS);
		console.log(
			`ROW discard-durably ${JSON.stringify({ settledWhileHeld, flushesWhileHeld, settledAfter, callers: hold.callers })}`,
		);

		expect(settledWhileHeld).toBe(false);
		expect(flushesWhileHeld).toBe(1);
		expect(settledAfter).toBe(true);
		await expect(discard).resolves.toBeUndefined();
		expect(manager.getBranch().filter(entry => discardedIdOf(entry) === discardedId)).toHaveLength(1);
	});

	it("discardEntryDurably of an entry the manager does not hold writes nothing and does not flush", async () => {
		const { manager } = seeded();
		const flush = vi.spyOn(manager, "flush");
		const before = manager.getEntries().length;

		await manager.discardEntryDurably("no-such-entry");

		expect(flush).not.toHaveBeenCalled();
		expect(manager.getEntries()).toHaveLength(before);
	});

	it("the empty-stop retry does not ask again while the flush of its drop has not settled", async () => {
		// The empty-stop retry drops its turn with dropPersistedAssistantTurnDurably, which awaits discardEntryDurably.
		const sessionManager = SessionManager.inMemory();
		const hold = holdFlush(sessionManager);
		const row = rows.session({
			model: rows.opus,
			sessionManager,
			answer: (model: Model, attempt: number): MockResponse => {
				if (routeOf(model) === OPUS_ROUTE && attempt === 1) {
					hold.arm();
					return EMPTY_STOP;
				}
				return OK;
			},
		});

		const running = turn(row.live, "Review this change");
		const askedWhileHeld = await until(() => row.requests.length > 1, 1_000);
		const requestsWhileHeld = routesOf(row.requests);
		hold.release();
		const ended = await within(running, TURN_BOUND_MS);
		report("empty-stop-retry", row, { askedWhileHeld, requestsWhileHeld, ended, flushCallers: hold.callers });

		expect(askedWhileHeld).toBe(false);
		expect(requestsWhileHeld).toEqual([OPUS_ROUTE]);
		expect(hold.callers.some(caller => caller.includes("discardEntryDurably"))).toBe(true);
		expect(ended).toBe(true);
		expect(routesOf(row.requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
		expect(lastAssistant(row.live)?.stopReason).toBe("stop");
	}, 30_000);
});
