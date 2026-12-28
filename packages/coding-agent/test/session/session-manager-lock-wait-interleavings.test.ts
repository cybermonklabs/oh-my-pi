/**
 * Every ordering of the events around one lock-wait window of `SessionManager`, on a fake indexed store that holds a
 * row lock the way the SQL store's fence meets one, and on the fake clock: the window opening (the first write failing
 * at its fence), the window's timer coming due, a holder of the atomic persistence lock (an atomic append whose first
 * drain after it starts stays held for a while, so it holds that lock without driving the window), an outside
 * `flush()`, a second atomic append (as vibe's mode exit makes: custom entries and a mode change), the store's lock
 * going, and the window's expiry.
 *
 * The session's frontier lets the sends of those orderings append, so every window send is an append there; the atomic
 * appends' own whole writes are full writes. The last cases owe a change no append carries, whose sends are full writes.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";

/** The fence's wait for the row lock, as the SQL store's `lock_timeout`, and the window's settle allowance. */
const FENCE_MS = 2000;
const WINDOW_MS = 3000;
/** How long the holder's first drain stays held. */
const HOLD_MS = 600;
/** When the window opens: the first write is sent at 0 behind the lock and fails at its fence. */
const OPENED = FENCE_MS;
const TIMER = OPENED + 250;
const EXPIRY = OPENED + WINDOW_MS;
const LOCK_WAIT_OPENED = "Session write waits behind a database lock; it is sent again until it lands";
const LOCK_WAIT_ENDED = "Session write's wait behind a database lock ended";

type Event = "opens" | "timer" | "holder" | "release" | "flush" | "atomic" | "unlock" | "expiry";
const EVENTS: readonly Event[] = ["opens", "timer", "holder", "flush", "atomic", "unlock", "expiry"];
const ANCHORS: Partial<Record<Event, number>> = { opens: OPENED, timer: TIMER, expiry: EXPIRY };

/**
 * The first set has all 630 orders with opening < timer < expiry and opening < unlock. The second inserts an explicit
 * release, with the holder taking the atomic lock before opening, flush, atomic and release: another 630 orders,
 * including all 168 whose release follows expiry.
 */
function orderings(): Event[][] {
	const all: Event[][] = [];
	const permute = (prefix: Event[], rest: readonly Event[], explicitRelease: boolean): void => {
		if (rest.length === 0) {
			const at = (event: Event) => prefix.indexOf(event);
			const windowOrder = at("opens") < at("timer") && at("timer") < at("expiry") && at("opens") < at("unlock");
			const holderOrder =
				!explicitRelease ||
				(["opens", "flush", "atomic", "release"] as const).every(event => at("holder") < at(event));
			if (windowOrder && holderOrder) all.push(prefix);
			return;
		}
		for (const event of rest)
			permute(
				[...prefix, event],
				rest.filter(other => other !== event),
				explicitRelease,
			);
	};
	permute([], EVENTS, false);
	permute([], [...EVENTS, "release"], true);
	return all;
}

/**
 * When each event of `order` happens: the opening, the timer and the expiry at their times; the others spread evenly
 * before the opening (while the first write waits at its fence), between it and the timer, between the timer and the
 * expiry, or after the expiry within the settle allowance.
 */
function schedule(order: readonly Event[]): Array<{ event: Event; at: number }> {
	const spans: Array<[from: number, to: number]> = [
		[OPENED - 1600, OPENED - 100],
		[OPENED + 20, TIMER - 20],
		[TIMER + 150, EXPIRY - 100],
		[EXPIRY + 100, EXPIRY + FENCE_MS - 200],
	];
	const segments: Event[][] = [[], [], [], []];
	let segment = 0;
	const timed: Array<{ event: Event; at: number }> = [];
	for (const event of order) {
		const anchor = ANCHORS[event];
		if (anchor === undefined) segments[segment]!.push(event);
		else {
			segment++;
			timed.push({ event, at: anchor });
		}
	}
	segments.forEach((events, index) => {
		const [from, to] = spans[index]!;
		const step = (to - from) / (events.length + 1);
		events.forEach((event, at) => {
			timed.push({ event, at: Math.round(from + step * (at + 1)) });
		});
	});
	return timed.sort((a, b) => a.at - b.at);
}

interface ExpectedWindow {
	outcome: "landed" | "expired";
	decisionAt: number;
	sends: number;
	runnableAt: number;
}

/**
 * Independent fixture model: a pre-window atomic preflight first flushes the writer, waiting for the initial fence.
 * Its next drain consumes the holder's gate, including when an earlier atomic request owns the persistence lock.
 * The drain reports that failed write again on completion; the shared schedule pauses 250 ms after that report.
 * Each later failed fence consumes 2 s then another 250 ms. A send due before expiry can still land after it.
 */
function expectedWindow(order: readonly Event[]): ExpectedWindow {
	const at = Object.fromEntries(schedule(order).map(item => [item.event, item.at])) as Record<Event, number>;
	let runnableAt = OPENED;
	if (at.holder < OPENED) {
		runnableAt = order.includes("release") ? Math.max(OPENED, at.release) : OPENED + HOLD_MS;
	}
	let due = Math.max(TIMER, runnableAt + 250);
	let sends = 0;
	for (;;) {
		const sent = Math.max(runnableAt, due);
		if (sent >= EXPIRY) return { outcome: "expired", decisionAt: EXPIRY, sends, runnableAt };
		sends++;
		const fenceEnd = sent + FENCE_MS;
		if (at.unlock < fenceEnd) {
			return { outcome: "landed", decisionAt: Math.max(sent, at.unlock), sends, runnableAt };
		}
		if (fenceEnd >= EXPIRY) return { outcome: "expired", decisionAt: fenceEnd, sends, runnableAt };
		due = fenceEnd + 250;
	}
}

interface RequestOrigin {
	name: string;
	at: number;
}

interface WindowOutcome {
	id: number;
	openedAt: number;
	endedAt?: number;
	outcome?: unknown;
}

const requestOrigin = new AsyncLocalStorage<RequestOrigin>();

/** A store whose writes meet a row lock while it is held: each waits for it for {@link FENCE_MS}, then fails. */
class LockingBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly mtimes = new Map<string, number>();
	locked = false;
	readonly writes: Array<{
		kind: "append" | "full";
		at: number;
		request: RequestOrigin | undefined;
		window: WindowOutcome | undefined;
	}> = [];
	window: WindowOutcome | undefined;
	inFlight = 0;
	maxInFlight = 0;
	#waiters = new Set<() => void>();
	#mtime = 1;

	unlock(): void {
		this.locked = false;
		for (const wake of this.#waiters) wake();
		this.#waiters.clear();
	}

	async #write(kind: "append" | "full", apply: () => void): Promise<void> {
		this.writes.push({ kind, at: performance.now(), request: requestOrigin.getStore(), window: this.window });
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (this.locked) await this.#fence();
			apply();
		} finally {
			this.inFlight--;
		}
	}

	#fence(): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const wake = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			this.#waiters.delete(wake);
			reject(Object.assign(new Error("canceling statement due to lock timeout"), { errno: "55P03" }));
		}, FENCE_MS);
		this.#waiters.add(wake);
		return promise;
	}

	async init(): Promise<void> {}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.files].map(([path, content]) => ({
			path,
			size: Buffer.byteLength(content, "utf8"),
			mtimeMs: this.mtimes.get(path) ?? 0,
		}));
	}

	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return text === undefined ? null : { text, title: undefined };
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(path) ?? "", "utf8");
		const prefix = bytes.subarray(0, prefixBytes).toString("utf8");
		const suffix = suffixBytes > 0 ? bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString("utf8") : "";
		return [prefix, suffix, undefined];
	}

	append(path: string, line: string): Promise<void> {
		return this.#write("append", () => {
			this.files.set(path, (this.files.get(path) ?? "") + line);
			this.mtimes.set(path, this.#mtime++);
		});
	}

	writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		_title?: unknown,
		expectedSize?: number | null,
	): Promise<void> {
		return this.#write("full", () => {
			const current = this.files.get(path) ?? null;
			const actualSize = current === null ? null : Buffer.byteLength(current, "utf8");
			if (expectedSize !== undefined && actualSize !== expectedSize) {
				throw new SessionWriteConflictError(path, expectedSize, actualSize);
			}
			this.files.set(path, content);
			this.mtimes.set(path, mtimeMs);
		});
	}

	async updateSessionTitle(path: string, _title: unknown, mtimeMs: number): Promise<void> {
		this.mtimes.set(path, mtimeMs);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		this.files.set(path, "");
		this.mtimes.set(path, mtimeMs);
	}

	async remove(paths: string[]): Promise<void> {
		for (const path of paths) {
			this.files.delete(path);
			this.mtimes.delete(path);
		}
	}

	async move(src: string, dst: string, mtimeMs: number): Promise<void> {
		const content = this.files.get(src);
		if (content === undefined) throw new Error(`ENOENT: ${src}`);
		this.files.delete(src);
		this.files.set(dst, content);
		this.mtimes.set(dst, mtimeMs);
	}
}

/** An indexed store with the SQL store's window: the window and the settle allowance its fence gives. */
class LockWaitStorage extends IndexedSessionStorage {
	get lockWaitWindowMs(): number {
		return WINDOW_MS;
	}

	get lockWaitSettleMs(): number {
		return FENCE_MS;
	}
}

function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/** Let every promise the fake clock's last step released run. */
async function settleMicrotasks(): Promise<void> {
	for (let turn = 0; turn < 40; turn++) await Promise.resolve();
}

/** Move the fake clock to `at`, in 5 ms steps, running what each step releases. */
async function advanceTo(start: number, at: number): Promise<void> {
	while (performance.now() - start < at) {
		vi.advanceTimersByTime(Math.min(5, at - (performance.now() - start)));
		await settleMicrotasks();
	}
}

function captureBackgroundFailure(storage: LockWaitStorage): (error: Error) => void {
	let report: ((error: Error) => void) | undefined;
	const openWriter = storage.openWriter.bind(storage);
	storage.openWriter = (...args) => {
		report = args[1]?.onError;
		return openWriter(...args);
	};
	return error => {
		if (!report) throw new Error("The fixture has not opened an append writer.");
		report(error);
	};
}

function trackOutcome(outcomes: Record<string, unknown>, name: string, work: Promise<unknown>): void {
	void work.then(
		() => {
			outcomes[name] = "resolved";
		},
		(error: unknown) => {
			outcomes[name] = error;
		},
	);
}

interface Waiter {
	name: string;
	startedAt: number;
	settledAt?: number;
	callbackAt?: number;
	failure?: unknown;
}

/** Compare every observed effect with the independent schedule model, including recovery after the decision. */
async function violations(order: readonly Event[]): Promise<string[]> {
	const expected = expectedWindow(order);
	const backend = new LockingBackend();
	const storage = new LockWaitStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	manager.appendMessage(assistantMessage("before the lock"));
	await manager.flush();
	await storage.drain();
	const sessionId = manager.getSessionId();
	const errors: Error[] = [];
	manager.onPersistenceError(error => errors.push(error));
	let holdNextDrain = false;
	let drainReleasedAt = 0;
	const explicitRelease = order.includes("release") ? Promise.withResolvers<void>() : undefined;
	const drain = storage.drain.bind(storage);
	storage.drain = async (path?: string) => {
		if (holdNextDrain) {
			holdNextDrain = false;
			await (explicitRelease ? explicitRelease.promise : Bun.sleep(HOLD_MS));
			drainReleasedAt = performance.now();
		}
		return drain(path);
	};
	vi.useFakeTimers();
	const start = performance.now();
	backend.writes.length = 0;
	backend.maxInFlight = 0;
	const windows: WindowOutcome[] = [];
	const log = (message: string, context?: Record<string, unknown>) => {
		if (context?.sessionId !== sessionId) return;
		if (message === LOCK_WAIT_OPENED) {
			const window: WindowOutcome = { id: windows.length + 1, openedAt: performance.now() - start };
			windows.push(window);
			backend.window = window;
		}
		if (message === LOCK_WAIT_ENDED && backend.window) {
			backend.window.endedAt = performance.now() - start;
			backend.window.outcome = context.outcome;
			backend.window = undefined;
		}
	};
	const warn = spyOn(logger, "warn").mockImplementation(log);
	const info = spyOn(logger, "info").mockImplementation(log);
	const error = spyOn(logger, "error").mockImplementation(() => {});
	const waiters: Waiter[] = [];
	const call = (name: string, run: (waiter: Waiter) => Promise<unknown>) => {
		const waiter: Waiter = { name, startedAt: performance.now() - start };
		waiters.push(waiter);
		requestOrigin.run({ name, at: waiter.startedAt }, () => {
			void run(waiter).then(
				() => {
					waiter.settledAt = performance.now() - start;
				},
				(failure: unknown) => {
					waiter.failure = failure;
					waiter.settledAt = performance.now() - start;
				},
			);
		});
	};
	const found: string[] = [];
	try {
		backend.locked = true;
		requestOrigin.run({ name: "pending", at: 0 }, () => {
			manager.appendMessage({ role: "user", content: "pending behind the lock", timestamp: Date.now() });
		});
		for (const { event, at } of schedule(order)) {
			await advanceTo(start, at);
			if (event === "holder" || event === "atomic") {
				if (event === "holder") holdNextDrain = true;
				call(event, waiter =>
					manager.appendEntriesAtomically(() => {
						waiter.callbackAt = performance.now() - start;
						manager.appendCustomEntry("lock-wait-test", {
							from: event === "holder" ? "the holder" : "the atomic append",
						});
						if (event === "atomic") manager.appendModeChange("none");
					}),
				);
			} else if (event === "flush") call("flush", () => manager.flush());
			else if (event === "release") explicitRelease?.resolve();
			else if (event === "unlock") backend.unlock();
		}
		await advanceTo(start, EXPIRY + FENCE_MS * 3 + HOLD_MS);
		const first = windows[0];
		if (!first || Math.abs(first.openedAt - OPENED) > 10) {
			found.push(`window opened at ${first?.openedAt ?? "never"}`);
		}
		if (first?.outcome !== expected.outcome) {
			found.push(
				`model ${expected.outcome} (${expected.sends} sends; runnable ${expected.runnableAt}), window ${String(first?.outcome)} at ${first?.endedAt}; drain ${drainReleasedAt - start}; writes ${backend.writes.map(write => `${write.kind}:${Math.round(write.at - start)}:${write.request?.name}`).join(",")}`,
			);
		}
		if (first?.endedAt === undefined || first.endedAt > EXPIRY + FENCE_MS + 50) {
			found.push(`window decided at ${first?.endedAt ?? "never"}`);
		}
		if (expected.outcome === "landed" && errors.length > 0) found.push(`reported ${errors.map(e => e.message)}`);
		if (expected.outcome === "expired" && errors.length !== 1) found.push(`reported ${errors.length} failures`);
		const allWindowWrites = backend.writes.filter(write => write.at - start >= OPENED && write.window === first);
		if (expected.sends === 0 && allWindowWrites.length !== 0) {
			found.push(`model permits no send, window issued ${allWindowWrites.length}`);
		}
		if (backend.maxInFlight > 1) found.push(`${backend.maxInFlight} writes in flight`);
		const content = [...backend.files.values()].join("");
		const count = (text: string) => content.split(text).length - 1;
		if (count("pending behind the lock") > 1) found.push("pending entry duplicated");
		if (expected.outcome === "landed" && count("pending behind the lock") !== 1) found.push("pending entry missing");
		for (const waiter of waiters) {
			const old = expected.outcome === "expired" && waiter.startedAt < expected.decisionAt;
			if (old && waiter.failure === undefined) found.push(`${waiter.name} crossed expiry but resolved`);
			if (old && waiter.callbackAt !== undefined)
				found.push(`${waiter.name} entered callback at ${waiter.callbackAt}`);
			if (!old && waiter.failure !== undefined)
				found.push(
					`${waiter.name} at ${waiter.startedAt} failed at ${waiter.settledAt}: ${String(waiter.failure)}; model ${expected.outcome}/${expected.decisionAt}; callback ${waiter.callbackAt}; writes ${backend.writes.map(write => `${write.kind}:${Math.round(write.at - start)}:${write.request?.name}`).join(",")}`,
				);
			const marker =
				waiter.name === "holder" ? "the holder" : waiter.name === "atomic" ? "the atomic append" : undefined;
			if (marker && count(marker) !== (waiter.failure === undefined ? 1 : 0)) {
				found.push(`${waiter.name} outcome/marker mismatch: ${count(marker)}`);
			}
			const prerequisite = Math.max(EXPIRY + FENCE_MS, drainReleasedAt - start);
			const deadline = Math.max(prerequisite, waiter.startedAt + WINDOW_MS + FENCE_MS) + 100;
			if (waiter.settledAt === undefined || waiter.settledAt > deadline) {
				found.push(`${waiter.name} settled at ${waiter.settledAt ?? "never"}, past ${deadline}`);
			}
		}
		if (manager.getSessionId() !== sessionId) found.push("session id changed");
		const recoveryAt = performance.now() - start;
		call("explicit recovery", () => manager.flush());
		await advanceTo(start, recoveryAt + FENCE_MS + 100);
		if (waiters.at(-1)?.failure !== undefined || waiters.at(-1)?.settledAt === undefined) {
			found.push("explicit recovery failed");
		}
		if ([...backend.files.values()].join("").split("pending behind the lock").length - 1 !== 1) {
			found.push("accepted pending entry not recoverable exactly once");
		}
		if (first?.outcome === "expired" && first.endedAt !== undefined) {
			for (const write of backend.writes) {
				if (!write.request) {
					found.push(`unattributed ${write.kind} at ${write.at - start}`);
					continue;
				}
				if (write.at - start > first.endedAt && write.request.at < first.endedAt) {
					found.push(
						`expired request ${write.request.name} wrote ${write.kind} at ${Math.round(write.at - start)}`,
					);
				}
			}
		}
	} finally {
		explicitRelease?.resolve();
		await settleMicrotasks();
		vi.useRealTimers();
		warn.mockRestore();
		info.mockRestore();
		error.mockRestore();
		await manager.close().catch(() => undefined);
	}
	return found;
}

describe("SessionManager lock-wait window interleavings", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("fails each call made before a window expired that a held drain kept waiting past the expiry, writing nothing for it, while a call made after the expiry writes", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before the lock"));
		await manager.flush();
		await storage.drain();
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const sessionId = manager.getSessionId();
		let decidedAt: number | undefined;
		const warn = spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (context?.sessionId === sessionId && message === LOCK_WAIT_ENDED && context.outcome === "expired") {
				decidedAt ??= performance.now();
			}
		});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const release = Promise.withResolvers<void>();
		let holdNextDrain = false;
		const drain = storage.drain.bind(storage);
		storage.drain = async (path?: string) => {
			if (holdNextDrain) {
				holdNextDrain = false;
				await release.promise;
			}
			return drain(path);
		};
		const callbacks: string[] = [];
		const outcomes: Record<string, unknown> = {};
		const call = (name: string, run: () => Promise<unknown>) => {
			void run().then(
				() => {
					outcomes[name] = "resolved";
				},
				(failure: unknown) => {
					outcomes[name] = failure instanceof Error && "errno" in failure ? failure.errno : String(failure);
				},
			);
		};
		vi.useFakeTimers();
		const start = performance.now();
		backend.writes.length = 0;
		try {
			backend.locked = true;
			manager.appendMessage({ role: "user", content: "pending behind the lock", timestamp: Date.now() });
			await advanceTo(start, 1150);
			holdNextDrain = true;
			call("holder", () =>
				manager.appendEntriesAtomically(() => {
					callbacks.push("holder");
					manager.appendCustomEntry("lock-wait-test", { from: "the holder" });
				}),
			);
			await advanceTo(start, 2050);
			call("ensureOnDisk", () => manager.ensureOnDisk());
			await advanceTo(start, 3233);
			call("flush", () => manager.flush());
			await advanceTo(start, 4067);
			call("atomic", () =>
				manager.appendEntriesAtomically(() => {
					callbacks.push("atomic");
					manager.appendCustomEntry("lock-wait-test", { from: "the atomic append" });
					manager.appendModeChange("none");
				}),
			);
			await advanceTo(start, 5667);
			backend.unlock();
			await advanceTo(start, 6233);
			release.resolve();
			await advanceTo(start, 9000);
			const decided = decidedAt === undefined ? Number.NaN : Math.round(decidedAt - start);
			const late = backend.writes
				.filter(write => write.at - start > decided)
				.map(write => `${write.kind} at ${Math.round(write.at - start)}`);
			const content = [...backend.files.values()].join("");
			expect({
				decided,
				outcomes,
				callbacks,
				late,
				pending: content.split("pending behind the lock").length - 1,
				errors: errors.map(failure => ("errno" in failure ? failure.errno : failure.message)),
			}).toEqual({
				decided: 5005,
				outcomes: { ensureOnDisk: "55P03", flush: "55P03", holder: "55P03", atomic: "55P03" },
				callbacks: [],
				late: [],
				pending: 0,
				errors: ["55P03"],
			});
			call("after the expiry", () => manager.flush());
			await advanceTo(start, 12_000);
			expect({
				outcome: outcomes["after the expiry"],
				pending: [...backend.files.values()].join("").split("pending behind the lock").length - 1,
				id: manager.getSessionId(),
			}).toEqual({ outcome: "resolved", pending: 1, id: sessionId });
		} finally {
			release.resolve();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("keeps an old flush and unrun atomic callback expired when a fresh append recovers before their failed send is observed", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		await storage.initialize();
		const failedSend = Promise.withResolvers<void>();
		const observedSend = Promise.withResolvers<void>();
		const releasedDrain = Promise.withResolvers<void>();
		let delaySendSettlement = false;
		const openWriter = storage.openWriter.bind(storage);
		storage.openWriter = (...args) => {
			const writer = openWriter(...args);
			const appendSync = writer.appendSync?.bind(writer);
			let appended = false;
			if (appendSync) {
				writer.appendSync = line => {
					appendSync(line);
					appended = true;
				};
			}
			const flush = writer.flush.bind(writer);
			writer.flush = () => {
				const confirmation = flush();
				const confirmsAppend = appended;
				appended = false;
				// Closing the failed writer also flushes it, but that call issued no window send.
				if (!delaySendSettlement || !confirmsAppend) return confirmation;
				delaySendSettlement = false;
				const confirmThen = confirmation.then.bind(confirmation);
				confirmation.then = (onfulfilled, onrejected) => {
					const settled = confirmThen(onfulfilled, onrejected);
					const settledThen = settled.then.bind(settled);
					// Delay only the send observer; the store and other confirmation consumers can finish.
					settled.then = (onfulfilled, onrejected) =>
						onrejected
							? settledThen(onfulfilled, onrejected)
							: settledThen(async value => {
									await observedSend.promise;
									return value;
								}).then(onfulfilled, onrejected);
					return settled;
				};
				return confirmation;
			};
			return writer;
		};
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before the lock"));
		await manager.flush();
		await storage.drain();
		const sessionId = manager.getSessionId();
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		let holdDrain = false;
		let draining = false;
		const drain = storage.drain.bind(storage);
		storage.drain = async path => {
			if (holdDrain) {
				holdDrain = false;
				draining = true;
				await releasedDrain.promise;
			}
			return drain(path);
		};
		const outcomes: Record<string, unknown> = {};
		const callbacks: string[] = [];
		const call = (name: string, run: () => Promise<unknown>) => {
			requestOrigin.run({ name, at: performance.now() }, () => {
				void run().then(
					() => {
						outcomes[name] = "resolved";
					},
					(failure: unknown) => {
						outcomes[name] = failure instanceof Error && "errno" in failure ? failure.errno : String(failure);
					},
				);
			});
		};
		vi.useFakeTimers();
		const start = performance.now();
		backend.writes.length = 0;
		try {
			backend.locked = true;
			manager.appendMessage({ role: "user", content: "retained expired entry", timestamp: Date.now() });
			await advanceTo(start, OPENED + 20);
			const append = backend.append.bind(backend);
			backend.append = async (...args) => {
				try {
					await append(...args);
				} catch (failure) {
					await failedSend.promise;
					throw failure;
				}
			};
			delaySendSettlement = true;
			call("holder", () =>
				manager.appendEntriesAtomically(() => {
					callbacks.push("holder");
					manager.appendCustomEntry("lock-wait-test", { from: "expired holder" });
				}),
			);
			await advanceTo(start, TIMER + 50);
			call("old flush", () => manager.flush());
			call("old atomic", () =>
				manager.appendEntriesAtomically(() => {
					callbacks.push("old atomic");
					manager.appendModeChange("none");
				}),
			);
			holdDrain = true;
			await advanceTo(start, EXPIRY + FENCE_MS + 100);
			expect({
				outcomes,
				callbacks,
				failure: errors.map(failure => ("errno" in failure ? failure.errno : failure.message)),
			}).toEqual({
				outcomes: { holder: "55P03", "old atomic": "55P03" },
				callbacks: [],
				failure: ["55P03"],
			});
			failedSend.resolve();
			await settleMicrotasks();
			expect(draining).toBe(true);
			backend.unlock();
			requestOrigin.run({ name: "fresh recovery", at: performance.now() }, () => {
				manager.appendCustomEntry("lock-wait-test", { from: "fresh recovery marker" });
			});
			await settleMicrotasks();
			await drain(manager.getSessionFile()).catch(() => undefined);
			expect({
				failure: manager.getPersistenceFailure(),
				pending: [...backend.files.values()].join("").split("retained expired entry").length - 1,
				fresh: [...backend.files.values()].join("").split("fresh recovery marker").length - 1,
				oldFlush: outcomes["old flush"],
			}).toEqual({ failure: undefined, pending: 1, fresh: 1, oldFlush: undefined });
			observedSend.resolve();
			await settleMicrotasks();
			releasedDrain.resolve();
			await advanceTo(start, EXPIRY + FENCE_MS + 500);
			expect({
				outcomes,
				callbacks,
				lateWrites: backend.writes
					.filter(write => write.at - start > EXPIRY + FENCE_MS)
					.map(write => write.request?.name),
				errors: errors.map(failure => ("errno" in failure ? failure.errno : failure.message)),
				id: manager.getSessionId(),
			}).toEqual({
				outcomes: { holder: "55P03", "old atomic": "55P03", "old flush": "55P03" },
				callbacks: [],
				lateWrites: ["fresh recovery"],
				errors: ["55P03"],
				id: sessionId,
			});
		} finally {
			failedSend.resolve();
			observedSend.resolve();
			releasedDrain.resolve();
			backend.unlock();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	for (const send of ["append", "deferred publish"] as const) {
		it(`keeps a ${send}'s conflict recovery in flight through expiry and its settle allowance`, async () => {
			const backend = new LockingBackend();
			const storage = new LockWaitStorage(backend);
			Object.defineProperty(storage, "acquireSessionClaim", {
				value: async () => () => {},
			});
			Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			if (send === "append") {
				manager.appendMessage(assistantMessage("before the lock"));
				await manager.flush();
				await storage.drain();
			}
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const sessionId = manager.getSessionId();
			const ended: Array<{ at: number; outcome: unknown }> = [];
			const warn = spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
				if (context?.sessionId === sessionId && message === LOCK_WAIT_ENDED) {
					ended.push({ at: performance.now(), outcome: context.outcome });
				}
			});
			const info = spyOn(logger, "info").mockImplementation((message: string, context?: Record<string, unknown>) => {
				if (context?.sessionId === sessionId && message === LOCK_WAIT_ENDED) {
					ended.push({ at: performance.now(), outcome: context.outcome });
				}
			});
			const error = spyOn(logger, "error").mockImplementation(() => {});
			const held = Promise.withResolvers<void>();
			let recovering = false;
			let attempts = 0;
			vi.useFakeTimers();
			const start = performance.now();
			try {
				backend.locked = true;
				manager.appendMessage({ role: "user", content: "recovered window send", timestamp: Date.now() });
				if (send === "deferred publish") manager.appendMessage(assistantMessage("pending answer"));
				await advanceTo(start, OPENED + 20);
				backend.unlock();
				const writeFull = backend.writeFull.bind(backend);
				backend.writeFull = async (...args) => {
					recovering = true;
					await held.promise;
					return writeFull(...args);
				};
				if (send === "append") {
					backend.append = async path => {
						attempts++;
						const size = Buffer.byteLength(backend.files.get(path) ?? "");
						throw new SessionWriteConflictError(path, size, size + 1);
					};
				} else {
					let conflicted = false;
					const confirm = storage.confirmWrites.bind(storage);
					storage.confirmWrites = path => {
						attempts++;
						if (!conflicted) {
							conflicted = true;
							return Promise.reject(new SessionWriteConflictError(path, 0, 1));
						}
						return confirm(path);
					};
					const sync = storage.writeLinesSync.bind(storage);
					storage.writeLinesSync = (...args) => {
						if (!conflicted) return;
						sync(...args);
					};
				}
				await advanceTo(start, EXPIRY + 100);
				expect({ recovering, ended, errors: errors.length }).toEqual({
					recovering: true,
					ended: [],
					errors: 0,
				});
				await advanceTo(start, EXPIRY + 695);
				expect({ ended, errors: errors.length }).toEqual({ ended: [], errors: 0 });
				held.resolve();
				await advanceTo(start, EXPIRY + 720);
				expect({
					ended: ended.map(event => event.outcome),
					stored: [...backend.files.values()].join("").split("recovered window send").length - 1,
					errors: errors.length,
					id: manager.getSessionId(),
					maxInFlight: backend.maxInFlight,
				}).toEqual({ ended: ["landed"], stored: 1, errors: 0, id: sessionId, maxInFlight: 1 });
				expect(attempts).toBeGreaterThan(0);
			} finally {
				held.resolve();
				await settleMicrotasks();
				vi.useRealTimers();
				warn.mockRestore();
				info.mockRestore();
				error.mockRestore();
				await manager.close().catch(() => undefined);
			}
		});
	}

	for (const origin of ["window send", "pre-window append"] as const) {
		it(`keeps a ${origin}'s conflict-recovery read from authorizing a new publish after expiry`, async () => {
			const backend = new LockingBackend();
			const storage = new LockWaitStorage(backend);
			Object.defineProperty(storage, "acquireSessionClaim", { value: async () => () => {} });
			Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
			const reportFailure = captureBackgroundFailure(storage);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage(assistantMessage("before the recovery read"));
			await manager.flush();
			await storage.drain();
			const sessionId = manager.getSessionId();
			const errors: Error[] = [];
			manager.onPersistenceError(failure => errors.push(failure));
			const ended: Array<{ outcome: unknown; attempts: unknown }> = [];
			const log = (message: string, context?: Record<string, unknown>) => {
				if (message === LOCK_WAIT_ENDED) ended.push({ outcome: context?.outcome, attempts: context?.attempts });
			};
			const warn = spyOn(logger, "warn").mockImplementation(log);
			const info = spyOn(logger, "info").mockImplementation(log);
			const error = spyOn(logger, "error").mockImplementation(() => {});
			const readGate = Promise.withResolvers<void>();
			const conflictGate = Promise.withResolvers<void>();
			const refresh = storage.refresh.bind(storage);
			const append = backend.append.bind(backend);
			let reading = false;
			let conflicts = 0;
			storage.refresh = async scope => {
				reading = true;
				await readGate.promise;
				return refresh(scope);
			};
			const refuseWithConflict = async (path: string) => {
				conflicts++;
				if (origin === "pre-window append") await conflictGate.promise;
				const size = Buffer.byteLength(backend.files.get(path) ?? "");
				throw new SessionWriteConflictError(path, size, size + 1);
			};
			vi.useFakeTimers();
			const start = performance.now();
			backend.writes.length = 0;
			try {
				if (origin === "window send") backend.locked = true;
				else backend.append = refuseWithConflict;
				manager.appendCustomEntry("read-gated-retained-entry", { from: "retained across the recovery read" });
				if (origin === "window send") {
					await advanceTo(start, OPENED + 20);
					backend.unlock();
					backend.append = refuseWithConflict;
					await advanceTo(start, TIMER + 50);
					expect({ reading, conflicts, ended, errors: errors.length }).toEqual({
						reading: true,
						conflicts: 1,
						ended: [],
						errors: 0,
					});
				} else {
					await settleMicrotasks();
					reportFailure(Object.assign(new Error("window opened after the append was issued"), { errno: "55P03" }));
					await advanceTo(start, WINDOW_MS + 800);
					expect({ reading, conflicts, ended, errors: errors.length }).toEqual({
						reading: false,
						conflicts: 1,
						ended: [{ outcome: "expired", attempts: 1 }],
						errors: 1,
					});
					conflictGate.resolve();
					await settleMicrotasks();
					expect(reading).toBe(true);
				}
				const expiredAt = origin === "window send" ? EXPIRY + 800 : WINDOW_MS + 900;
				await advanceTo(start, expiredAt);
				expect({
					reading,
					ended,
					errors: errors.length,
					stored: [...backend.files.values()].join("").split("retained across the recovery read").length - 1,
				}).toEqual({
					reading: true,
					ended: [{ outcome: "expired", attempts: origin === "window send" ? 2 : 1 }],
					errors: 1,
					stored: 0,
				});
				const before = backend.writes.length;
				readGate.resolve();
				await settleMicrotasks();
				await advanceTo(start, expiredAt + 200);
				expect({
					writes: backend.writes.slice(before).map(write => write.kind),
					stored: [...backend.files.values()].join("").split("retained across the recovery read").length - 1,
					memory: manager
						.getEntries()
						.filter(entry => entry.type === "custom")
						.map(entry => entry.customType),
					unsaved: manager.holdsUnsavedChange(),
					sessionId: manager.getSessionId(),
				}).toEqual({
					writes: [],
					stored: 0,
					memory: ["read-gated-retained-entry"],
					unsaved: true,
					sessionId,
				});
				backend.append = append;
				storage.refresh = refresh;
				await manager.ensureOnDisk();
				expect({
					stored: [...backend.files.values()].join("").split("retained across the recovery read").length - 1,
					writes: backend.writes.slice(before).map(write => write.kind),
					sessionId: manager.getSessionId(),
				}).toEqual({ stored: 1, writes: ["full"], sessionId });
			} finally {
				readGate.resolve();
				conflictGate.resolve();
				storage.refresh = refresh;
				backend.append = append;
				backend.unlock();
				try {
					const cleanupAt = performance.now() - start + WINDOW_MS + FENCE_MS + 1000;
					await advanceTo(start, cleanupAt);
					const closing = manager.close().catch(() => undefined);
					await advanceTo(start, cleanupAt + 250);
					await closing;
				} finally {
					vi.useRealTimers();
					warn.mockRestore();
					info.mockRestore();
					error.mockRestore();
				}
			}
		});
	}

	it("rejects an atomic rewrite whose direct conflict-recovery read crosses expiry without publishing again", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		Object.defineProperty(storage, "acquireSessionClaim", { value: async () => () => {} });
		Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
		const reportFailure = captureBackgroundFailure(storage);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before the direct atomic recovery read"));
		const changedId = manager.appendCustomEntry("atomic-rewrite-recovery-marker", {
			from: "before the direct recovery edit",
		});
		await manager.flush();
		await storage.drain();
		const sessionId = manager.getSessionId();
		const file = manager.getSessionFile() ?? "";
		const errors: Error[] = [];
		manager.onPersistenceError(failure => errors.push(failure));
		const notices: string[] = [];
		manager.onEntryAppended = entry => {
			if (entry.type === "custom") notices.push(entry.customType);
		};
		const ended: Array<{ outcome: unknown; attempts: unknown }> = [];
		const log = (message: string, context?: Record<string, unknown>) => {
			if (message === LOCK_WAIT_ENDED) ended.push({ outcome: context?.outcome, attempts: context?.attempts });
		};
		const warn = spyOn(logger, "warn").mockImplementation(log);
		const info = spyOn(logger, "info").mockImplementation(log);
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const readGate = Promise.withResolvers<void>();
		const refresh = storage.refresh.bind(storage);
		const writeFull = backend.writeFull.bind(backend);
		const outcomes: Record<string, unknown> = {};
		let refreshes = 0;
		let publications = 0;
		let reading = false;
		storage.refresh = async scope => {
			if (++refreshes === 2) {
				reading = true;
				await readGate.promise;
			}
			return refresh(scope);
		};
		backend.writeFull = (...args) => {
			if (++publications <= 2) {
				const actualSize = Buffer.byteLength(backend.files.get(args[0]) ?? "");
				return writeFull(args[0], args[1], args[2], args[3], actualSize + 1);
			}
			return writeFull(...args);
		};
		vi.useFakeTimers();
		const start = performance.now();
		backend.writes.length = 0;
		try {
			manager.updateEntryBody(changedId, entry => {
				if (entry.type !== "custom") throw new Error("The direct rewrite target is not custom.");
				entry.data = { from: "rewritten through the direct recovery read" };
			});
			trackOutcome(outcomes, "old rewrite", manager.rewriteEntries());
			await advanceTo(start, 50);
			expect({
				reading,
				refreshes,
				publications,
				writes: backend.writes.map(write => write.kind),
				outcomes,
				errors,
			}).toEqual({
				reading: true,
				refreshes: 2,
				publications: 2,
				writes: ["full", "full"],
				outcomes: {},
				errors: [],
			});
			manager.appendCustomEntry("direct-recovery-retained-tail", {
				from: "retained during the direct atomic recovery read",
			});
			const windowError = Object.assign(new Error("window opened inside the atomic recovery read"), {
				errno: "55P03",
			});
			reportFailure(windowError);
			await advanceTo(start, WINDOW_MS + 800);
			expect({
				outcomes,
				ended,
				errors,
				notices,
				publications,
				stored: (backend.files.get(file) ?? "").includes("rewritten through the direct recovery read"),
				tail: (backend.files.get(file) ?? "").includes("retained during the direct atomic recovery read"),
			}).toEqual({
				outcomes: {},
				ended: [{ outcome: "expired", attempts: 1 }],
				errors: [windowError],
				notices: ["direct-recovery-retained-tail"],
				publications: 2,
				stored: false,
				tail: false,
			});
			const before = backend.writes.length;
			readGate.resolve();
			await settleMicrotasks();
			await advanceTo(start, WINDOW_MS + 1000);
			expect({
				writes: backend.writes.slice(before).map(write => write.kind),
				publications,
				stored: (backend.files.get(file) ?? "").includes("rewritten through the direct recovery read"),
				tail: (backend.files.get(file) ?? "").includes("retained during the direct atomic recovery read"),
			}).toEqual({ writes: [], publications: 2, stored: false, tail: false });
			expect(outcomes["old rewrite"]).toBe(windowError);
			expect(manager.getPersistenceFailure()).toBe(windowError);
			const changed = manager.getEntry(changedId);
			expect({
				ended,
				errors,
				notices,
				memory: manager
					.getEntries()
					.filter(entry => entry.type === "custom")
					.map(entry => entry.customType),
				data: changed?.type === "custom" ? changed.data : undefined,
				unsaved: manager.holdsUnsavedChange(),
				sessionId: manager.getSessionId(),
			}).toEqual({
				ended: [{ outcome: "expired", attempts: 1 }],
				errors: [windowError],
				notices: ["direct-recovery-retained-tail"],
				memory: ["atomic-rewrite-recovery-marker", "direct-recovery-retained-tail"],
				data: { from: "rewritten through the direct recovery read" },
				unsaved: true,
				sessionId,
			});
			storage.refresh = refresh;
			backend.writeFull = writeFull;
			await manager.ensureOnDisk();
			await manager.flush();
			const recovered = backend.files.get(file) ?? "";
			expect({
				writes: backend.writes.slice(before).map(write => write.kind),
				changed: recovered.split("rewritten through the direct recovery read").length - 1,
				tail: recovered.split("retained during the direct atomic recovery read").length - 1,
				outcomeUnchanged: outcomes["old rewrite"] === windowError,
				notices,
				errors,
				ended,
				failure: manager.getPersistenceFailure(),
				unsaved: manager.holdsUnsavedChange(),
				sessionId: manager.getSessionId(),
			}).toEqual({
				writes: ["full"],
				changed: 1,
				tail: 1,
				outcomeUnchanged: true,
				notices: ["direct-recovery-retained-tail"],
				errors: [windowError],
				ended: [{ outcome: "expired", attempts: 1 }],
				failure: undefined,
				unsaved: false,
				sessionId,
			});
		} finally {
			readGate.resolve();
			storage.refresh = refresh;
			backend.writeFull = writeFull;
			backend.unlock();
			try {
				const cleanupAt = performance.now() - start + WINDOW_MS + FENCE_MS + 1000;
				await advanceTo(start, cleanupAt);
				const closing = manager.close().catch(() => undefined);
				await advanceTo(start, cleanupAt + 250);
				await closing;
			} finally {
				vi.useRealTimers();
				warn.mockRestore();
				info.mockRestore();
				error.mockRestore();
			}
		}
	});

	it("uses the store's settle allowance for an actual send held across window expiry", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before the lock"));
		await manager.flush();
		await storage.drain();
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const sessionId = manager.getSessionId();
		let openedAt: number | undefined;
		const ended: Array<{ at: number; outcome: unknown }> = [];
		const warn = spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (context?.sessionId !== sessionId) return;
			if (message === LOCK_WAIT_OPENED) openedAt = performance.now();
			if (message === LOCK_WAIT_ENDED) ended.push({ at: performance.now(), outcome: context.outcome });
		});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const held = Promise.withResolvers<void>();
		let sending = false;
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.locked = true;
			manager.appendMessage({ role: "user", content: "held across expiry", timestamp: Date.now() });
			await advanceTo(start, OPENED + 20);
			expect(openedAt).toBeDefined();
			backend.locked = false;
			const append = backend.append.bind(backend);
			backend.append = async (path, line) => {
				sending = true;
				await held.promise;
				return append(path, line);
			};
			await advanceTo(start, EXPIRY + 695);
			expect({ sending, ended, errors: errors.length }).toEqual({ sending: true, ended: [], errors: 0 });
			await advanceTo(start, EXPIRY + 720);
			expect({
				ended: ended.map(event => ({
					afterOpening: Math.round(event.at - (openedAt ?? Number.NaN)),
					outcome: event.outcome,
				})),
				errors: errors.map(failure => ("errno" in failure ? failure.errno : failure.message)),
				stored: [...backend.files.values()].join("").includes("held across expiry"),
				id: manager.getSessionId(),
			}).toEqual({
				ended: [{ afterOpening: 3700, outcome: "expired" }],
				errors: ["55P03"],
				stored: false,
				id: sessionId,
			});
		} finally {
			held.resolve();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("retains a deferred whole publish's tail after its window and allowance expire until a fresh flush", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const errors: Error[] = [];
		manager.onPersistenceError(failure => errors.push(failure));
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const held = Promise.withResolvers<void>();
		let publishing = false;
		const writeFull = backend.writeFull.bind(backend);
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.locked = true;
			manager.appendMessage(assistantMessage("deferred issued prefix"));
			await advanceTo(start, OPENED + 20);
			backend.unlock();
			backend.writeFull = async (...args) => {
				publishing = true;
				await held.promise;
				return writeFull(...args);
			};
			await advanceTo(start, TIMER + 50);
			expect(publishing).toBe(true);
			manager.appendMessage({ role: "user", content: "deferred retained tail", timestamp: Date.now() });
			await advanceTo(start, EXPIRY + 800);
			expect(errors).toHaveLength(1);
			const before = backend.writes.length;
			held.resolve();
			await advanceTo(start, EXPIRY + 900);
			const content = [...backend.files.values()].join("");
			expect({
				writes: backend.writes.slice(before).map(write => write.kind),
				prefix: content.split("deferred issued prefix").length - 1,
				tail: content.split("deferred retained tail").length - 1,
				unsaved: manager.holdsUnsavedChange(),
				failure: manager.getPersistenceFailure(),
			}).toEqual({ writes: ["full"], prefix: 1, tail: 0, unsaved: true, failure: errors[0] });
			await manager.flush();
			expect({
				tail: [...backend.files.values()].join("").split("deferred retained tail").length - 1,
				writes: backend.writes.slice(before).map(write => write.kind),
				failure: manager.getPersistenceFailure(),
			}).toEqual({ tail: 1, writes: ["full", "append"], failure: undefined });
		} finally {
			held.resolve();
			backend.unlock();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	for (const expires of [false, true]) {
		it(`a pre-window atomic rewrite ${expires ? "retains its tail after expiry" : "publishes its still-current tail"} without cancelling its issued body`, async () => {
			const backend = new LockingBackend();
			const storage = new LockWaitStorage(backend);
			const reportFailure = captureBackgroundFailure(storage);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage(assistantMessage("atomic durable prefix"));
			await manager.flush();
			await storage.drain();
			manager.appendCustomEntry("lock-wait-test", { from: "writer before atomic rewrite" });
			await manager.flush();
			await storage.drain();
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const info = spyOn(logger, "info").mockImplementation(() => {});
			const error = spyOn(logger, "error").mockImplementation(() => {});
			const held = Promise.withResolvers<void>();
			const outcomes: Record<string, unknown> = {};
			const writeFull = backend.writeFull.bind(backend);
			let publishing = false;
			vi.useFakeTimers();
			const start = performance.now();
			backend.writes.length = 0;
			try {
				backend.writeFull = async (...args) => {
					publishing = true;
					await held.promise;
					return writeFull(...args);
				};
				trackOutcome(outcomes, "rewrite", manager.rewriteEntries());
				await advanceTo(start, 100);
				expect(publishing).toBe(true);
				manager.appendMessage({ role: "user", content: "atomic retained tail", timestamp: Date.now() });
				if (expires) reportFailure(Object.assign(new Error("atomic rewrite lock timeout"), { errno: "55P03" }));
				await advanceTo(start, expires ? WINDOW_MS + FENCE_MS + 200 : 200);
				if (expires) expect(manager.getPersistenceFailure()).toBeInstanceOf(Error);
				backend.unlock();
				const before = backend.writes.length;
				held.resolve();
				await advanceTo(start, expires ? WINDOW_MS + FENCE_MS + 300 : 300);
				const content = [...backend.files.values()].join("");
				expect({
					rewrite: outcomes.rewrite,
					writes: backend.writes.slice(before).map(write => write.kind),
					prefix: content.split("atomic durable prefix").length - 1,
					tail: content.split("atomic retained tail").length - 1,
					unsaved: manager.holdsUnsavedChange(),
				}).toEqual({
					rewrite: "resolved",
					writes: expires ? ["full"] : ["full", "append"],
					prefix: 1,
					tail: expires ? 0 : 1,
					unsaved: expires,
				});
				if (expires) {
					await manager.flush();
					expect({
						tail: [...backend.files.values()].join("").split("atomic retained tail").length - 1,
						writes: backend.writes.slice(before).map(write => write.kind),
					}).toEqual({ tail: 1, writes: ["full", "append"] });
				}
			} finally {
				held.resolve();
				backend.unlock();
				await settleMicrotasks();
				vi.useRealTimers();
				warn.mockRestore();
				info.mockRestore();
				error.mockRestore();
				await manager.close().catch(() => undefined);
			}
		});
	}

	const dirtyLoopRows = [
		{
			row: "current",
			name: "an atomic batch dirty loop publishes its still-current concurrent tail without rolling back its committed batch",
		},
		{
			row: "fresh preflight",
			name: "an atomic batch dirty loop retains its concurrent tail after expiry without rolling back its committed batch",
		},
		{
			row: "abandoned",
			name: "an atomic batch dirty loop never announces its retained tail after a repeated new session abandons it",
		},
		{
			row: "released",
			name: "an atomic batch dirty loop never announces its retained tail after its entries are released",
		},
		{
			row: "snapshot pending",
			name: "an atomic batch dirty loop restores an unconfirmed tail notification with its journal snapshot",
		},
		{
			row: "snapshot delivered",
			name: "an atomic batch dirty loop does not repeat a tail notification delivered before snapshot restoration",
		},
		{
			row: "clone persisted",
			name: "an atomic batch dirty loop keeps retained-tail notifications owned by the original when its persisted clone publishes",
		},
		{
			row: "clone memory",
			name: "an atomic batch dirty loop keeps retained-tail notifications owned by the original when its memory-only clone persists a copy",
		},
	] as const;
	for (const { row, name } of dirtyLoopRows) {
		const expires = row !== "current";
		it(name, async () => {
			const backend = new LockingBackend();
			const storage = new LockWaitStorage(backend);
			Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage(assistantMessage("before the atomic batch"));
			await manager.flush();
			await storage.drain();
			const earlierJournal =
				row === "snapshot pending" || row === "snapshot delivered" ? manager.captureState() : undefined;
			const errors: Error[] = [];
			manager.onPersistenceError(failure => errors.push(failure));
			const notices: string[] = [];
			manager.onEntryAppended = entry => {
				if (entry.type === "custom") notices.push(entry.customType);
			};
			const ended: Array<{ attempts: unknown; outcome: unknown }> = [];
			const log = (message: string, context?: Record<string, unknown>) => {
				if (message === LOCK_WAIT_ENDED) ended.push({ attempts: context?.attempts, outcome: context?.outcome });
			};
			const warn = spyOn(logger, "warn").mockImplementation(log);
			const info = spyOn(logger, "info").mockImplementation(log);
			const error = spyOn(logger, "error").mockImplementation(() => {});
			const held = Promise.withResolvers<void>();
			const writeFull = backend.writeFull.bind(backend);
			const bodies: string[] = [];
			const outcomes: Record<string, unknown> = {};
			const callbacks: string[] = [];
			let publishing = false;
			vi.useFakeTimers();
			const start = performance.now();
			backend.writes.length = 0;
			try {
				backend.writeFull = async (...args) => {
					bodies.push(args[1]);
					if (expires && bodies.length === 1) return writeFull(...args);
					publishing = true;
					await held.promise;
					return writeFull(...args);
				};
				backend.locked = expires;
				const batch = manager.appendEntriesAtomically(() => {
					callbacks.push("batch");
					manager.appendCustomEntry("committed-batch-marker", { from: "atomic batch committed prefix" });
					return "committed batch result";
				});
				void batch.then(
					value => {
						outcomes.batch = value;
					},
					(failure: unknown) => {
						outcomes.batch = failure;
					},
				);
				await advanceTo(start, expires ? TIMER + 50 : 100);
				expect({
					publishing,
					callbacks,
					outcomes,
					batchInBody: bodies.at(-1)?.includes("atomic batch committed prefix"),
					tailInBody: bodies.at(-1)?.includes("atomic batch concurrent retained tail"),
					notices,
				}).toEqual({
					publishing: true,
					callbacks: ["batch"],
					outcomes: {},
					batchInBody: true,
					tailInBody: false,
					notices: [],
				});
				manager.appendCustomEntry("concurrent-tail-marker", { from: "atomic batch concurrent retained tail" });
				await advanceTo(start, expires ? EXPIRY + 800 : 200);
				expect({
					outcomes,
					notices,
					errors: errors.length,
					ended,
				}).toEqual({
					outcomes: {},
					notices: [],
					errors: expires ? 1 : 0,
					ended: expires ? [{ attempts: 2, outcome: "expired" }] : [],
				});
				backend.unlock();
				const before = backend.writes.length;
				held.resolve();
				await advanceTo(start, expires ? EXPIRY + 1000 : 400);
				const content = [...backend.files.values()].join("");
				expect({
					outcomes,
					writes: backend.writes.slice(before).map(write => write.kind),
					bodies: bodies.length,
					batch: content.split("atomic batch committed prefix").length - 1,
					tail: content.split("atomic batch concurrent retained tail").length - 1,
					memory: manager
						.getEntries()
						.filter(entry => entry.type === "custom")
						.map(entry => entry.customType),
					notices,
					unsaved: manager.holdsUnsavedChange(),
				}).toEqual({
					outcomes: { batch: "committed batch result" },
					writes: expires ? ["full"] : ["full", "full"],
					bodies: 2,
					batch: 1,
					tail: expires ? 0 : 1,
					memory: ["committed-batch-marker", "concurrent-tail-marker"],
					notices: expires ? ["committed-batch-marker"] : ["committed-batch-marker", "concurrent-tail-marker"],
					unsaved: expires,
				});
				if (row === "fresh preflight") {
					backend.locked = true;
					const freshAt = performance.now() - start;
					trackOutcome(
						outcomes,
						"fresh preflight",
						manager.appendEntriesAtomically(() => {
							callbacks.push("fresh preflight must not run");
							manager.appendCustomEntry("unrun-fresh-marker", { from: "unrun fresh preflight" });
						}),
					);
					await advanceTo(start, freshAt + WINDOW_MS + FENCE_MS + 500);
					const refused = [...backend.files.values()].join("");
					const freshFailure = outcomes["fresh preflight"];
					expect({
						batch: outcomes.batch,
						freshFailure:
							freshFailure instanceof Error && "errno" in freshFailure
								? freshFailure.errno
								: String(freshFailure),
						callbacks,
						batchStored: refused.split("atomic batch committed prefix").length - 1,
						tailStored: refused.split("atomic batch concurrent retained tail").length - 1,
						memory: manager
							.getEntries()
							.filter(entry => entry.type === "custom")
							.map(entry => entry.customType),
						notices,
						unsaved: manager.holdsUnsavedChange(),
					}).toEqual({
						batch: "committed batch result",
						freshFailure: "55P03",
						callbacks: ["batch"],
						batchStored: 1,
						tailStored: 0,
						memory: ["committed-batch-marker", "concurrent-tail-marker"],
						notices: ["committed-batch-marker"],
						unsaved: true,
					});
					expect(freshFailure).toBeInstanceOf(Error);
					backend.unlock();
					const beforeRecovery = backend.writes.length;
					await manager.flush();
					const recovered = [...backend.files.values()].join("");
					expect({
						batchResult: outcomes.batch,
						writes: backend.writes.slice(beforeRecovery).map(write => write.kind),
						batch: recovered.split("atomic batch committed prefix").length - 1,
						tail: recovered.split("atomic batch concurrent retained tail").length - 1,
						notices,
					}).toEqual({
						batchResult: "committed batch result",
						writes: ["append"],
						batch: 1,
						tail: 1,
						notices: ["committed-batch-marker", "concurrent-tail-marker"],
					});
				}
				const customTypes = () =>
					manager
						.getEntries()
						.filter(entry => entry.type === "custom")
						.map(entry => entry.customType);
				if (row === "snapshot pending" || row === "snapshot delivered") {
					if (!earlierJournal) throw new Error("The snapshot row has no earlier journal.");
					const retainedSnapshot = manager.captureState();
					expect({
						memory: customTypes(),
						notices,
						unsaved: manager.holdsUnsavedChange(),
						stored:
							[...backend.files.values()].join("").split("atomic batch concurrent retained tail").length - 1,
					}).toEqual({
						memory: ["committed-batch-marker", "concurrent-tail-marker"],
						notices: ["committed-batch-marker"],
						unsaved: true,
						stored: 0,
					});
					if (row === "snapshot delivered") {
						await manager.ensureOnDisk();
						expect({
							notices,
							stored:
								[...backend.files.values()].join("").split("atomic batch concurrent retained tail").length - 1,
						}).toEqual({ notices: ["committed-batch-marker", "concurrent-tail-marker"], stored: 1 });
					}
					const noticesBeforeRestore = notices.slice();
					const writesBeforeRestore = backend.writes.length;
					manager.restoreState(earlierJournal);
					expect({ memory: customTypes(), notices }).toEqual({
						memory: [],
						notices: noticesBeforeRestore,
					});
					manager.restoreState(retainedSnapshot);
					expect({
						memory: customTypes(),
						notices,
						writes: backend.writes.length - writesBeforeRestore,
					}).toEqual({
						memory: ["committed-batch-marker", "concurrent-tail-marker"],
						notices: noticesBeforeRestore,
						writes: 0,
					});
					await manager.ensureOnDisk();
					await manager.flush();
					const restoredContent = [...backend.files.values()].join("");
					expect({
						batchResult: outcomes.batch,
						memory: customTypes(),
						notices,
						batch: restoredContent.split("atomic batch committed prefix").length - 1,
						tail: restoredContent.split("atomic batch concurrent retained tail").length - 1,
						unsaved: manager.holdsUnsavedChange(),
					}).toEqual({
						batchResult: "committed batch result",
						memory: ["committed-batch-marker", "concurrent-tail-marker"],
						notices: ["committed-batch-marker", "concurrent-tail-marker"],
						batch: 1,
						tail: 1,
						unsaved: false,
					});
					await manager.ensureOnDisk();
					await manager.flush();
					expect(notices).toEqual(["committed-batch-marker", "concurrent-tail-marker"]);
				}
				if (row === "clone persisted" || row === "clone memory") {
					const persist = row === "clone persisted";
					const originalFile = manager.getSessionFile() ?? "";
					const clone = manager.cloneCurrentSession({ persist });
					const cloneNotices: string[] = [];
					const copyNotices: string[] = [];
					let copy: SessionManager | undefined = undefined;
					clone.onEntryAppended = entry => {
						if (entry.type === "custom") cloneNotices.push(entry.customType);
					};
					try {
						expect({
							notices,
							cloneFile: clone.getSessionFile(),
							cloneMemory: clone
								.getEntries()
								.filter(entry => entry.type === "custom")
								.map(entry => entry.customType),
							originalTail:
								(backend.files.get(originalFile) ?? "").split("atomic batch concurrent retained tail").length -
								1,
						}).toEqual({
							notices: ["committed-batch-marker"],
							cloneFile: persist ? originalFile : undefined,
							cloneMemory: ["committed-batch-marker", "concurrent-tail-marker"],
							originalTail: 0,
						});
						await clone.flush();
						await clone.ensureOnDisk();
						await clone.flush();
						expect({
							notices,
							cloneNotices,
							originalTail:
								(backend.files.get(originalFile) ?? "").split("atomic batch concurrent retained tail").length -
								1,
							originalUnsaved: manager.holdsUnsavedChange(),
						}).toEqual({
							notices: ["committed-batch-marker"],
							cloneNotices: [],
							originalTail: persist ? 1 : 0,
							originalUnsaved: true,
						});
						copy = await clone.persistCopy({ sessionDir: "/sessions/copy", suppressBreadcrumb: true }, storage);
						copy.onEntryAppended = entry => {
							if (entry.type === "custom") copyNotices.push(entry.customType);
						};
						await copy.ensureOnDisk();
						await copy.flush();
						const copyFile = copy.getSessionFile() ?? "";
						const copiedContent = backend.files.get(copyFile) ?? "";
						expect({
							notices,
							cloneNotices,
							copyNotices,
							separateCopy: copyFile !== originalFile && copy.getSessionId() !== manager.getSessionId(),
							batch: copiedContent.split("atomic batch committed prefix").length - 1,
							tail: copiedContent.split("atomic batch concurrent retained tail").length - 1,
							originalTail:
								(backend.files.get(originalFile) ?? "").split("atomic batch concurrent retained tail").length -
								1,
						}).toEqual({
							// The copy's write lands on the store that refused the original, which then sends its own tail.
							notices: persist
								? ["committed-batch-marker"]
								: ["committed-batch-marker", "concurrent-tail-marker"],
							cloneNotices: [],
							copyNotices: [],
							separateCopy: true,
							batch: 1,
							tail: 1,
							originalTail: 1,
						});
						await manager.ensureOnDisk();
						await manager.flush();
						expect({
							notices,
							cloneNotices,
							copyNotices,
							memory: customTypes(),
							tail:
								(backend.files.get(originalFile) ?? "").split("atomic batch concurrent retained tail").length -
								1,
							unsaved: manager.holdsUnsavedChange(),
						}).toEqual({
							notices: ["committed-batch-marker", "concurrent-tail-marker"],
							cloneNotices: [],
							copyNotices: [],
							memory: ["committed-batch-marker", "concurrent-tail-marker"],
							tail: 1,
							unsaved: false,
						});
						clone.appendCustomEntry("clone-only-marker", { from: "clone observer probe" });
						await clone.ensureOnDisk();
						await clone.flush();
						copy.appendCustomEntry("copy-only-marker", { from: "copy observer probe" });
						await copy.ensureOnDisk();
						await copy.flush();
						await manager.ensureOnDisk();
						await manager.flush();
						expect({
							notices,
							cloneNotices,
							copyNotices,
							originalTail:
								(backend.files.get(originalFile) ?? "").split("atomic batch concurrent retained tail").length -
								1,
							cloneMarker:
								(backend.files.get(originalFile) ?? "").split('"customType":"clone-only-marker"').length - 1,
							copyMarker:
								(backend.files.get(copyFile) ?? "").split('"customType":"copy-only-marker"').length - 1,
							copyTail:
								(backend.files.get(copyFile) ?? "").split("atomic batch concurrent retained tail").length - 1,
							copyContainsCloneMarker: (backend.files.get(copyFile) ?? "").includes(
								'"customType":"clone-only-marker"',
							),
						}).toEqual({
							notices: ["committed-batch-marker", "concurrent-tail-marker"],
							cloneNotices: ["clone-only-marker"],
							copyNotices: ["copy-only-marker"],
							originalTail: 1,
							cloneMarker: persist ? 1 : 0,
							copyMarker: 1,
							copyTail: 1,
							copyContainsCloneMarker: false,
						});
					} finally {
						await copy?.close().catch(() => undefined);
						await clone.close().catch(() => undefined);
					}
				}
				if (row === "abandoned") {
					const oldFile = manager.getSessionFile() ?? "";
					const oldId = manager.getSessionId();
					backend.locked = true;
					const refusedAt = performance.now() - start;
					trackOutcome(outcomes, "refused switch", manager.newSession());
					await advanceTo(start, refusedAt + WINDOW_MS + FENCE_MS * 2 + 500);
					expect({
						refused: outcomes["refused switch"] instanceof Error,
						id: manager.getSessionId(),
						memory: customTypes(),
						notices,
						unsaved: manager.holdsUnsavedChange(),
					}).toEqual({
						refused: true,
						id: oldId,
						memory: ["committed-batch-marker", "concurrent-tail-marker"],
						notices: ["committed-batch-marker"],
						unsaved: true,
					});
					backend.unlock();
					let successorFile: string | undefined;
					const switchedAt = performance.now() - start;
					trackOutcome(
						outcomes,
						"abandoning switch",
						manager.newSession().then(file => {
							successorFile = file;
						}),
					);
					await advanceTo(start, switchedAt + 500);
					expect({
						switched: outcomes["abandoning switch"],
						successor: successorFile !== undefined && successorFile !== oldFile,
						id: manager.getSessionId() !== oldId,
						memory: customTypes(),
						notices,
					}).toEqual({
						switched: "resolved",
						successor: true,
						id: true,
						memory: [],
						notices: ["committed-batch-marker"],
					});
					manager.appendCustomEntry("successor-marker", { from: "successor ordinary entry" });
					const flushedAt = performance.now() - start;
					trackOutcome(outcomes, "successor flush", manager.flush());
					await advanceTo(start, flushedAt + 500);
					const oldContent = backend.files.get(oldFile) ?? "";
					const newContent = backend.files.get(successorFile ?? "") ?? "";
					expect({
						flush: outcomes["successor flush"],
						memory: customTypes(),
						notices,
						unsaved: manager.holdsUnsavedChange(),
						oldBatch: oldContent.split("atomic batch committed prefix").length - 1,
						oldTail: oldContent.split("atomic batch concurrent retained tail").length - 1,
						newTail: newContent.split("atomic batch concurrent retained tail").length - 1,
						successor: newContent.split("successor ordinary entry").length - 1,
					}).toEqual({
						flush: "resolved",
						memory: ["successor-marker"],
						notices: ["committed-batch-marker", "successor-marker"],
						unsaved: false,
						oldBatch: 1,
						oldTail: 0,
						newTail: 0,
						successor: 1,
					});
				}
				if (row === "released") {
					manager.seal();
					backend.locked = true;
					const closingAt = performance.now() - start;
					trackOutcome(outcomes, "refused terminal close", manager.close());
					await advanceTo(start, closingAt + FENCE_MS * 8 + 1000);
					expect({
						closed: outcomes["refused terminal close"] instanceof Error,
						memory: customTypes(),
						notices,
						unsaved: manager.holdsUnsavedChange(),
					}).toEqual({
						closed: true,
						memory: ["committed-batch-marker", "concurrent-tail-marker"],
						notices: ["committed-batch-marker"],
						unsaved: true,
					});
					manager.releaseRetainedEntries();
					backend.unlock();
					expect({ memory: customTypes(), notices }).toEqual({
						memory: [],
						notices: ["committed-batch-marker"],
					});
					const releasedAt = performance.now() - start;
					trackOutcome(outcomes, "flush after release", manager.flush());
					trackOutcome(outcomes, "recovery after release", manager.recoverPersistenceFromCurrentState());
					trackOutcome(outcomes, "second flush after release", manager.flush());
					await advanceTo(start, releasedAt + 500);
					expect({
						settled: ["flush after release", "recovery after release", "second flush after release"].every(
							call => call in outcomes,
						),
						memory: customTypes(),
						notices,
						unsaved: manager.holdsUnsavedChange(),
						tail: [...backend.files.values()].join("").split("atomic batch concurrent retained tail").length - 1,
					}).toEqual({
						settled: true,
						memory: [],
						notices: ["committed-batch-marker"],
						unsaved: true,
						tail: 0,
					});
				}
			} finally {
				held.resolve();
				backend.writeFull = writeFull;
				backend.unlock();
				try {
					const cleanupAt = performance.now() - start + WINDOW_MS + FENCE_MS + 1000;
					await advanceTo(start, cleanupAt);
					const closing = manager.close().catch(() => undefined);
					await advanceTo(start, cleanupAt + 250);
					await closing;
				} finally {
					vi.useRealTimers();
					warn.mockRestore();
					info.mockRestore();
					error.mockRestore();
				}
			}
		});
	}

	for (const callbackAction of [
		"confirm tail",
		"restore",
		"append child",
		"fresh append child",
		"fresh append restore",
		"fresh flush restore",
	] as const) {
		const restoreInCallback = callbackAction === "restore";
		const appendInCallback = callbackAction === "append child";
		const freshConfirmation = callbackAction.startsWith("fresh ");
		const restoreInTail = callbackAction === "fresh append restore" || callbackAction === "fresh flush restore";
		it(
			freshConfirmation
				? callbackAction === "fresh append child"
					? "delivers a fresh ordinary parent before a child created by its pending tail confirmation"
					: `finishes ${callbackAction === "fresh flush restore" ? "flush" : "ordinary append"} accounting before a pending tail callback restores an older journal`
				: restoreInCallback
					? "delivers selected B after restoring a snapshot captured in A before synchronously confirming child T"
					: appendInCallback
						? "delivers selected A B and confirmed tail T before an ordinary child appended inside A"
						: "delivers confirmed batch A B before child T when A synchronously confirms T on memory storage",
			async () => {
				const storage = new MemorySessionStorage();
				Object.defineProperty(storage, "lockWaitWindowMs", { value: WINDOW_MS });
				Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
				const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
				const rootId = manager.appendMessage(assistantMessage("before synchronous notification delivery"));
				await manager.flush();
				const file = manager.getSessionFile() ?? "";
				const earlierJournal = restoreInCallback || restoreInTail ? manager.captureState() : undefined;
				let deliverySnapshot = earlierJournal;
				let callbackRestores = 0;
				const errors: Error[] = [];
				manager.onPersistenceError(failure => errors.push(failure));
				const ended: Array<{ outcome: unknown; attempts: unknown }> = [];
				const log = (message: string, context?: Record<string, unknown>) => {
					if (message === LOCK_WAIT_ENDED) ended.push({ outcome: context?.outcome, attempts: context?.attempts });
				};
				const warn = spyOn(logger, "warn").mockImplementation(log);
				const info = spyOn(logger, "info").mockImplementation(log);
				const error = spyOn(logger, "error").mockImplementation(() => {});
				const held = Promise.withResolvers<void>();
				const initialFence = Promise.withResolvers<void>();
				const atomicWrite = storage.writeTextAtomic.bind(storage);
				const appendSync = storage.appendSync.bind(storage);
				const bodies: string[] = [];
				const appends: string[] = [];
				const notices: string[] = [];
				const flushFailures: unknown[] = [];
				const outcomes: Record<string, unknown> = {};
				let tailStoredDuringA = false;
				let tailId = "";
				let aId = "";
				let bId = "";
				storage.writeTextAtomic = async (path, content, options) => {
					bodies.push(content);
					if (bodies.length === 1) {
						await initialFence.promise;
						throw Object.assign(new Error("memory provider lock timeout"), { errno: "55P03" });
					}
					await held.promise;
					return atomicWrite(path, content, options);
				};
				storage.appendSync = (path, chunk) => {
					appends.push(chunk);
					appendSync(path, chunk);
				};
				manager.onEntryAppended = entry => {
					if (entry.type !== "custom") return;
					notices.push(entry.customType);
					if (freshConfirmation) {
						if (entry.customType !== "T") return;
						try {
							if (restoreInTail) {
								if (!earlierJournal) throw new Error("The tail restore row has no earlier journal.");
								manager.restoreState(earlierJournal);
							} else manager.appendCustomEntry("C", { from: "child of the fresh ordinary parent" });
						} catch (failure) {
							flushFailures.push(failure);
						}
						return;
					}
					if (entry.customType !== "A") return;
					try {
						if (restoreInCallback) {
							if (!earlierJournal) throw new Error("The callback restore row has no earlier journal.");
							if (callbackRestores++ > 0) return;
							deliverySnapshot = manager.captureState();
							const beforeRestore = storage.readTextSync(file);
							expect({
								notices,
								counts: ["A", "B", "T"].map(type => beforeRestore.split(`"customType":"${type}"`).length - 1),
							}).toEqual({ notices: ["A"], counts: [1, 1, 0] });
							manager.restoreState(earlierJournal);
							expect({
								memory: manager
									.getEntries()
									.filter(current => current.type === "custom")
									.map(current => current.customType),
								notices,
							}).toEqual({ memory: [], notices: ["A"] });
							return;
						}
						manager.flushSync();
						tailStoredDuringA = storage.readTextSync(file).includes('"customType":"T"');
						if (appendInCallback) manager.appendCustomEntry("C", { from: "child appended during A" });
						expect({ tailStoredDuringA, notices }).toEqual({ tailStoredDuringA: true, notices: ["A"] });
					} catch (failure) {
						flushFailures.push(failure);
					}
				};
				vi.useFakeTimers();
				const start = performance.now();
				try {
					const batch = manager.appendEntriesAtomically(() => {
						aId = manager.appendCustomEntry("A", { from: "confirmed parent A" });
						bId = manager.appendCustomEntry("B", { from: "confirmed parent B" });
						return "A B committed";
					});
					void batch.then(
						value => {
							outcomes.batch = value;
						},
						(failure: unknown) => {
							outcomes.batch = failure;
						},
					);
					await advanceTo(start, OPENED);
					initialFence.resolve();
					await settleMicrotasks();
					await advanceTo(start, TIMER + 50);
					expect({
						bodies: bodies.length,
						batchBody: bodies[1]?.includes('"customType":"A"') && bodies[1]?.includes('"customType":"B"'),
						tailBody: bodies[1]?.includes('"customType":"T"'),
						notices,
						outcomes,
					}).toEqual({ bodies: 2, batchBody: true, tailBody: false, notices: [], outcomes: {} });
					tailId = manager.appendCustomEntry("T", { from: "retained child T" });
					expect(manager.getEntries().find(entry => entry.id === tailId)?.parentId).toBe(bId);
					await advanceTo(start, EXPIRY + 800);
					expect({ ended, notices, outcomes, errors: errors.length }).toEqual({
						ended: [{ outcome: "expired", attempts: 2 }],
						notices: [],
						outcomes: {},
						errors: 1,
					});
					held.resolve();
					await settleMicrotasks();
					await advanceTo(start, EXPIRY + 1000);
					const content = storage.readTextSync(file);
					if (freshConfirmation) {
						expect({
							outcomes,
							notices,
							appends: appends.length,
							counts: ["A", "B", "T"].map(type => content.split(`"customType":"${type}"`).length - 1),
							unsaved: manager.holdsUnsavedChange(),
							errors: errors.length,
						}).toEqual({
							outcomes: { batch: "A B committed" },
							notices: ["A", "B"],
							appends: 0,
							counts: [1, 1, 0],
							unsaved: true,
							errors: 1,
						});
						let nextId: string | undefined;
						if (callbackAction === "fresh flush restore") manager.flushSync();
						else nextId = manager.appendCustomEntry("N", { from: "fresh ordinary parent" });
						const entries = manager.getEntries().filter(entry => entry.type === "custom");
						const stored = storage.readTextSync(file);
						if (restoreInTail) {
							expect({
								notices,
								flushFailures,
								newFailures: errors.slice(1),
								memory: entries.map(entry => entry.customType),
								storedTail: stored.split('"customType":"T"').length - 1,
								storedNext: stored.split('"customType":"N"').length - 1,
							}).toEqual({
								notices: ["A", "B", "T"],
								flushFailures: [],
								newFailures: [],
								memory: [],
								storedTail: 1,
								storedNext: callbackAction === "fresh flush restore" ? 0 : 1,
							});
							manager.flushSync();
							const resumedId = manager.appendCustomEntry("P", { from: "after callback restore" });
							await manager.flush();
							const recovered = storage.readTextSync(file);
							expect({
								notices,
								newFailures: errors.slice(1),
								parent: manager.getEntries().find(entry => entry.id === resumedId)?.parentId,
								removed: ["A", "B", "T", "N"].map(type => recovered.includes(`"customType":"${type}"`)),
								storedResumed: recovered.split('"customType":"P"').length - 1,
							}).toEqual({
								notices: ["A", "B", "T", "P"],
								newFailures: [],
								parent: rootId,
								removed: [false, false, false, false],
								storedResumed: 1,
							});
						} else {
							if (nextId === undefined) throw new Error("The fresh ordinary row recorded no parent id.");
							expect({
								notices,
								flushFailures,
								newFailures: errors.slice(1),
								memory: entries.map(entry => ({ type: entry.customType, parent: entry.parentId })),
								counts: ["A", "B", "T", "N", "C"].map(
									type => stored.split(`"customType":"${type}"`).length - 1,
								),
							}).toEqual({
								notices: ["A", "B", "T", "N", "C"],
								flushFailures: [],
								newFailures: [],
								memory: [
									{ type: "A", parent: rootId },
									{ type: "B", parent: aId },
									{ type: "T", parent: bId },
									{ type: "N", parent: tailId },
									{ type: "C", parent: nextId },
								],
								counts: [1, 1, 1, 1, 1],
							});
						}
					} else if (!restoreInCallback) {
						expect({
							outcomes,
							notices,
							flushFailures,
							tailStoredDuringA,
							appends: appends.length,
							bodies: bodies.length,
							counts: ["A", "B", "T"].map(type => content.split(`"customType":"${type}"`).length - 1),
							memory: manager
								.getEntries()
								.filter(entry => entry.type === "custom")
								.map(entry => ({ type: entry.customType, parent: entry.parentId })),
						}).toEqual({
							outcomes: { batch: "A B committed" },
							notices: appendInCallback ? ["A", "B", "T", "C"] : ["A", "B", "T"],
							flushFailures: [],
							tailStoredDuringA: true,
							appends: appendInCallback ? 2 : 1,
							bodies: 2,
							counts: [1, 1, 1],
							memory: [
								{ type: "A", parent: rootId },
								{ type: "B", parent: aId },
								{ type: "T", parent: bId },
								...(appendInCallback ? [{ type: "C", parent: tailId }] : []),
							],
						});
						await manager.flush();
						expect(notices).toEqual(appendInCallback ? ["A", "B", "T", "C"] : ["A", "B", "T"]);
						if (appendInCallback) {
							const child = manager
								.getEntries()
								.find(entry => entry.type === "custom" && entry.customType === "C");
							expect({
								childParent: child?.parentId,
								storedChild: storage.readTextSync(file).split('"customType":"C"').length - 1,
							}).toEqual({ childParent: tailId, storedChild: 1 });
						}
					} else {
						if (!earlierJournal || !deliverySnapshot)
							throw new Error("The callback restore row has no captured delivery.");
						const counts = (text: string) =>
							["A", "B", "T"].map(type => text.split(`"customType":"${type}"`).length - 1);
						const memory = () =>
							manager
								.getEntries()
								.filter(entry => entry.type === "custom")
								.map(entry => ({ type: entry.customType, parent: entry.parentId }));
						const chain = [
							{ type: "A", parent: rootId },
							{ type: "B", parent: aId },
							{ type: "T", parent: bId },
						];
						expect({
							outcomes,
							notices,
							flushFailures,
							callbackRestores,
							appends: appends.length,
							bodies: bodies.length,
							counts: counts(content),
							memory: memory(),
						}).toEqual({
							outcomes: { batch: "A B committed" },
							notices: ["A"],
							flushFailures: [],
							callbackRestores: 1,
							appends: 0,
							bodies: 2,
							counts: [1, 1, 0],
							memory: [],
						});
						manager.restoreState(deliverySnapshot);
						expect({
							memory: memory(),
							content: storage.readTextSync(file),
							appends: appends.length,
							bodies: bodies.length,
						}).toEqual({ memory: chain, content, appends: 0, bodies: 2 });
						manager.flushSync();
						const confirmed = storage.readTextSync(file);
						expect({
							notices,
							flushFailures,
							appends: appends.length,
							bodies: bodies.length,
							counts: counts(confirmed),
							memory: memory(),
						}).toEqual({
							notices: ["A", "B", "T"],
							flushFailures: [],
							appends: 1,
							bodies: 2,
							counts: [1, 1, 1],
							memory: chain,
						});
						await manager.flush();
						expect(notices).toEqual(["A", "B", "T"]);
						manager.restoreState(earlierJournal);
						manager.restoreState(deliverySnapshot);
						manager.flushSync();
						await manager.ensureOnDisk();
						await manager.flush();
						const reused = storage.readTextSync(file);
						expect({
							notices,
							callbackRestores,
							counts: counts(reused),
							memory: memory(),
							unsaved: manager.holdsUnsavedChange(),
						}).toEqual({
							notices: ["A", "B", "T"],
							callbackRestores: 1,
							counts: [1, 1, 1],
							memory: chain,
							unsaved: false,
						});
					}
				} finally {
					held.resolve();
					initialFence.resolve();
					storage.writeTextAtomic = atomicWrite;
					storage.appendSync = appendSync;
					try {
						const cleanupAt = performance.now() - start + WINDOW_MS + FENCE_MS + 1000;
						await advanceTo(start, cleanupAt);
						const closing = manager.close().catch(() => undefined);
						await advanceTo(start, cleanupAt + 250);
						await closing;
					} finally {
						vi.useRealTimers();
						warn.mockRestore();
						info.mockRestore();
						error.mockRestore();
					}
				}
			},
		);
	}

	for (const route of ["append", "title"] as const) {
		it(`delivers an observer's ordinary ${route} after its selected batch without callback reentry`, async () => {
			const storage = new MemorySessionStorage();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage(assistantMessage("before ordinary callback delivery"));
			await manager.flush();
			const notices: string[] = [];
			const callbackFailures: unknown[] = [];
			let insideCallback = false;
			let reentered = false;
			let titleChange: Promise<boolean> | undefined;
			manager.onEntryAppended = entry => {
				if (insideCallback) reentered = true;
				insideCallback = true;
				try {
					const type = entry.type === "custom" ? entry.customType : entry.type;
					notices.push(type);
					if (type !== "A") return;
					if (route === "append") manager.appendCustomEntry("C", { from: "ordinary callback child" });
					else titleChange = manager.setSessionName("callback title", "user");
					expect(notices).toEqual(["A"]);
				} catch (failure) {
					callbackFailures.push(failure);
				} finally {
					insideCallback = false;
				}
			};
			try {
				await manager.appendEntriesAtomically(() => {
					manager.appendCustomEntry("A", { from: "selected batch A" });
					manager.appendCustomEntry("B", { from: "selected batch B" });
				});
				await titleChange;
				await manager.flush();
				expect({ notices, reentered, callbackFailures }).toEqual({
					notices: route === "append" ? ["A", "B", "C"] : ["A", "B", "title_change"],
					reentered: false,
					callbackFailures: [],
				});
				const file = manager.getSessionFile() ?? "";
				const stored = storage.readTextSync(file);
				if (route === "append") {
					const entries = manager.getEntries().filter(entry => entry.type === "custom");
					expect({
						types: entries.map(entry => entry.customType),
						childParent: entries[2]?.parentId,
						bParent: entries[1]?.parentId,
						storedChild: stored.split('"customType":"C"').length - 1,
					}).toEqual({
						types: ["A", "B", "C"],
						childParent: entries[1]!.id,
						bParent: entries[0]!.id,
						storedChild: 1,
					});
				} else {
					expect({ title: manager.getSessionName(), storedTitle: stored.includes("callback title") }).toEqual({
						title: "callback title",
						storedTitle: true,
					});
				}
			} finally {
				await manager.close();
			}
		});
	}

	for (const route of ["append", "title"] as const) {
		it(`keeps reentrant ordinary ${route} notifications independent of deferred storage confirmation`, async () => {
			const backend = new LockingBackend();
			const storage = new LockWaitStorage(backend);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage(assistantMessage("before deferred ordinary notification delivery"));
			await manager.flush();
			const file = manager.getSessionFile() ?? "";
			const held = Promise.withResolvers<void>();
			const append = backend.append.bind(backend);
			backend.append = async (...args) => {
				await held.promise;
				return append(...args);
			};
			const notices: string[] = [];
			const callbackFailures: unknown[] = [];
			let titleChange: Promise<boolean> | undefined;
			manager.onEntryAppended = entry => {
				const type = entry.type === "custom" ? entry.customType : entry.type;
				notices.push(type);
				if (type !== "A") return;
				try {
					if (route === "append") manager.appendCustomEntry("C", { from: "unconfirmed ordinary child" });
					else titleChange = manager.setSessionName("unconfirmed callback title", "user");
					expect(notices).toEqual(["A"]);
				} catch (failure) {
					callbackFailures.push(failure);
				}
			};
			try {
				await manager.appendEntriesAtomically(() => {
					manager.appendCustomEntry("A", { from: "confirmed A" });
					manager.appendCustomEntry("B", { from: "confirmed B" });
				});
				await settleMicrotasks();
				expect({
					notices,
					callbackFailures,
					childStored: (backend.files.get(file) ?? "").includes(
						route === "append" ? '"customType":"C"' : "unconfirmed callback title",
					),
				}).toEqual({
					notices: route === "append" ? ["A", "B", "C"] : ["A", "B", "title_change"],
					callbackFailures: [],
					childStored: false,
				});
				const before = notices.slice();
				manager.appendCustomEntry("N", { from: "ordinary nonreentrant notification" });
				expect(notices).toEqual([...before, "N"]);
				held.resolve();
				await titleChange;
				await manager.flush();
				expect(notices).toEqual([...before, "N"]);
				const stored = backend.files.get(file) ?? "";
				expect({
					childStored: stored.includes(route === "append" ? '"customType":"C"' : "unconfirmed callback title"),
					nextStored: stored.split('"customType":"N"').length - 1,
				}).toEqual({ childStored: true, nextStored: 1 });
			} finally {
				held.resolve();
				await manager.close();
			}
		});
	}

	it("rechecks selected B confirmation after A persists an older journal and restores B", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before selected confirmation replacement"));
		await manager.flush();
		const file = manager.getSessionFile() ?? "";
		const rootJournal = manager.captureState();
		const notices: string[] = [];
		const callbackFailures: unknown[] = [];
		manager.onEntryAppended = entry => {
			if (entry.type !== "custom") return;
			notices.push(entry.customType);
			if (entry.customType !== "A") return;
			try {
				const selectedJournal = manager.captureState();
				manager.restoreState(rootJournal);
				manager.flushSync();
				expect(storage.readTextSync(file).includes('"customType":"B"')).toBe(false);
				manager.restoreState(selectedJournal);
			} catch (failure) {
				callbackFailures.push(failure);
			}
		};
		try {
			await manager.appendEntriesAtomically(() => {
				manager.appendCustomEntry("A", { from: "previously confirmed A" });
				manager.appendCustomEntry("B", { from: "restored unconfirmed B" });
			});
			expect({
				notices,
				callbackFailures,
				storedB: storage.readTextSync(file).includes('"customType":"B"'),
				memory: manager
					.getEntries()
					.filter(entry => entry.type === "custom")
					.map(entry => entry.customType),
				unsaved: manager.holdsUnsavedChange(),
			}).toEqual({
				notices: ["A"],
				callbackFailures: [],
				storedB: false,
				memory: ["A", "B"],
				unsaved: true,
			});
			manager.flushSync();
			await manager.flush();
			expect({
				notices,
				storedB: storage.readTextSync(file).split('"customType":"B"').length - 1,
				unsaved: manager.holdsUnsavedChange(),
			}).toEqual({ notices: ["A", "B"], storedB: 1, unsaved: false });
		} finally {
			await manager.close();
		}
	});

	it("uses a deferred publish's origin baseline when a later window W2 expires before its confirmation", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		Object.defineProperty(storage, "lockWaitWindowMs", { value: 100 });
		const reportFailure = captureBackgroundFailure(storage);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const ended: unknown[] = [];
		const warn = spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (message === LOCK_WAIT_ENDED) ended.push(context?.outcome);
		});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const confirmation = Promise.withResolvers<void>();
		const freshPublish = Promise.withResolvers<void>();
		const confirmWrites = storage.confirmWrites.bind(storage);
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.locked = true;
			manager.appendMessage(assistantMessage("before both expired windows"));
			await advanceTo(start, OPENED + 200);
			expect(ended).toEqual(["expired"]);
			backend.unlock();
			const expiredFailure = manager.getPersistenceFailure();
			expect(expiredFailure).toBeInstanceOf(Error);
			const staleDrain = await storage.drain().then(
				() => undefined,
				(failure: unknown) => failure,
			);
			expect(staleDrain).toBe(expiredFailure);
			await manager.ensureOnDisk();
			const firstWindowWrites = backend.writes.length;
			const writeFull = backend.writeFull.bind(backend);
			let freshPublishing = false;
			backend.writeFull = async (...args) => {
				freshPublishing = true;
				await freshPublish.promise;
				return writeFull(...args);
			};
			const currentSnapshot = manager.captureState();
			manager.restoreState({ ...currentSnapshot, durable: undefined });
			manager.appendCustomEntry("lock-wait-test", { from: "fresh publish after W1" });
			await settleMicrotasks();
			expect(freshPublishing).toBe(true);
			manager.appendCustomEntry("lock-wait-test", { from: "still current deferred tail" });
			freshPublish.resolve();
			await settleMicrotasks();
			expect({
				writes: backend.writes.slice(firstWindowWrites).map(write => write.kind),
				tail: [...backend.files.values()].join("").split("still current deferred tail").length - 1,
			}).toEqual({ writes: ["full", "append"], tail: 1 });
			backend.writeFull = writeFull;
			manager.appendCustomEntry("lock-wait-test", { from: "writer for background reports" });
			await settleMicrotasks();
			await storage.drain();
			const snapshot = manager.captureState();
			manager.restoreState({ ...snapshot, durable: undefined });
			let gated = false;
			storage.confirmWrites = path => {
				const confirmed = confirmWrites(path);
				if (gated) return confirmed;
				gated = true;
				return confirmed.then(() => confirmation.promise);
			};
			manager.appendCustomEntry("lock-wait-test", { from: "publish issued before W2" });
			await settleMicrotasks();
			expect(gated).toBe(true);
			const w2 = Object.assign(new Error("second window lock timeout"), { errno: "55P03" });
			reportFailure(w2);
			manager.appendCustomEntry("lock-wait-test", { from: "tail retained through W2" });
			await advanceTo(start, OPENED + 400);
			expect(ended).toEqual(["expired", "expired"]);
			const before = backend.writes.length;
			confirmation.resolve();
			await settleMicrotasks();
			expect({
				writes: backend.writes.slice(before).map(write => write.kind),
				prefix: [...backend.files.values()].join("").split("publish issued before W2").length - 1,
				tail: [...backend.files.values()].join("").split("tail retained through W2").length - 1,
				unsaved: manager.holdsUnsavedChange(),
			}).toEqual({ writes: [], prefix: 1, tail: 0, unsaved: true });
			await manager.ensureOnDisk();
			expect([...backend.files.values()].join("").split("tail retained through W2").length - 1).toBe(1);
		} finally {
			confirmation.resolve();
			freshPublish.resolve();
			backend.unlock();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("rejects an ordinary flush whose queued heal crosses expiry without writing retained entries", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		Object.defineProperty(storage, "lockWaitWindowMs", { value: 100 });
		const reportFailure = captureBackgroundFailure(storage);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before the queued heal"));
		await manager.flush();
		await storage.drain();
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const heldDrain = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		const initial = Object.assign(new Error("fixture retains a refused append"), { errno: "55P03" });
		const drain = storage.drain.bind(storage);
		let drains = 0;
		storage.drain = async path => {
			if (++drains === 2) await heldDrain.promise;
			return drain(path);
		};
		const outcomes: Record<string, unknown> = {};
		const failure = Object.assign(new Error("queued heal window expired"), { errno: "55P03" });
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.append = async () => {
				throw initial;
			};
			manager.appendCustomEntry("lock-wait-test", { from: "queued heal retained entry" });
			await settleMicrotasks();
			backend.append = append;
			const retained = manager.captureState();
			expect({ durable: retained.durable?.count, entries: retained.entries.length }).toEqual({
				durable: 1,
				entries: 2,
			});
			manager.restoreState(retained);
			await settleMicrotasks();
			await drain().catch(() => undefined);
			drains = 0;
			expect(manager.getPersistenceFailure()).toBeUndefined();
			expect(manager.captureState().durable?.count).toBe(1);
			backend.writes.length = 0;
			trackOutcome(outcomes, "first flush", manager.flush());
			trackOutcome(outcomes, "queue blocker", manager.flush());
			await settleMicrotasks();
			expect({ drains, writes: backend.writes.length }).toEqual({ drains: 2, writes: 0 });
			reportFailure(failure);
			await advanceTo(start, 150);
			heldDrain.resolve();
			await settleMicrotasks();
			expect({
				outcomes,
				writes: backend.writes.map(write => write.kind),
				retained: manager.getEntries().filter(entry => entry.type === "custom").length,
				stored: [...backend.files.values()].join("").split("queued heal retained entry").length - 1,
			}).toEqual({
				outcomes: { "first flush": failure, "queue blocker": failure },
				writes: [],
				retained: 1,
				stored: 0,
			});
			expect(outcomes["first flush"]).toBe(failure);
			expect(outcomes["queue blocker"]).toBe(failure);
			await manager.flush();
			expect([...backend.files.values()].join("").split("queued heal retained entry").length - 1).toBe(1);
		} finally {
			heldDrain.resolve();
			backend.append = append;
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("keeps a queued ordinary flush heal inside an open window until its scheduled send", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		const reportFailure = captureBackgroundFailure(storage);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before the open-window heal"));
		await manager.flush();
		await storage.drain();
		const errors: Error[] = [];
		manager.onPersistenceError(failure => errors.push(failure));
		const ended: Array<{ attempts: unknown; outcome: unknown }> = [];
		const log = (message: string, context?: Record<string, unknown>) => {
			if (message === LOCK_WAIT_ENDED) ended.push({ attempts: context?.attempts, outcome: context?.outcome });
		};
		const warn = spyOn(logger, "warn").mockImplementation(log);
		const info = spyOn(logger, "info").mockImplementation(log);
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const heldDrain = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		const initial = Object.assign(new Error("fixture retains an open-window append"), { errno: "55P03" });
		const failure = Object.assign(new Error("window opens behind the queued heal"), { errno: "55P03" });
		const drain = storage.drain.bind(storage);
		let drains = 0;
		storage.drain = async path => {
			if (++drains === 2) await heldDrain.promise;
			return drain(path);
		};
		const outcomes: Record<string, unknown> = {};
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.append = async () => {
				throw initial;
			};
			manager.appendCustomEntry("lock-wait-test", { from: "open-window retained entry" });
			await settleMicrotasks();
			backend.append = append;
			const retained = manager.captureState();
			expect({ durable: retained.durable?.count, entries: retained.entries.length }).toEqual({
				durable: 1,
				entries: 2,
			});
			manager.restoreState(retained);
			await settleMicrotasks();
			const stale = await drain().then(
				() => undefined,
				(reason: unknown) => reason,
			);
			expect(stale).toBe(initial);
			drains = 0;
			ended.length = 0;
			expect({
				failure: manager.getPersistenceFailure(),
				durable: manager.captureState().durable?.count,
			}).toEqual({ failure: undefined, durable: 1 });
			backend.writes.length = 0;
			trackOutcome(outcomes, "first flush", manager.flush());
			trackOutcome(outcomes, "queue blocker", manager.flush());
			await settleMicrotasks();
			expect({ drains, writes: backend.writes.length }).toEqual({ drains: 2, writes: 0 });
			reportFailure(failure);
			await advanceTo(start, 100);
			heldDrain.resolve();
			await settleMicrotasks();
			expect({
				outcomes,
				writes: backend.writes.map(write => write.kind),
				stored: [...backend.files.values()].join("").split("open-window retained entry").length - 1,
				ended,
				errors,
			}).toEqual({ outcomes: {}, writes: [], stored: 0, ended: [], errors: [] });
			await advanceTo(start, 245);
			expect({ writes: backend.writes.length, outcomes }).toEqual({ writes: 0, outcomes: {} });
			await advanceTo(start, 600);
			expect({
				outcomes,
				writes: backend.writes.map(write => ({ kind: write.kind, at: Math.round(write.at - start) })),
				stored: [...backend.files.values()].join("").split("open-window retained entry").length - 1,
				ended,
				errors,
			}).toEqual({
				outcomes: { "first flush": "resolved", "queue blocker": "resolved" },
				writes: [{ kind: "append", at: 250 }],
				stored: 1,
				ended: [{ attempts: 2, outcome: "landed" }],
				errors: [],
			});
		} finally {
			heldDrain.resolve();
			backend.append = append;
			storage.drain = drain;
			backend.unlock();
			try {
				await advanceTo(start, WINDOW_MS + FENCE_MS + 1000);
				const closing = manager.close().catch(() => undefined);
				await advanceTo(start, WINDOW_MS + FENCE_MS + 1250);
				await closing;
			} finally {
				vi.useRealTimers();
				warn.mockRestore();
				info.mockRestore();
				error.mockRestore();
			}
		}
	});

	for (const final of ["success", "failure"] as const) {
		it(`keeps stale drain A from deciding an in-flight window before exact send B ${final === "success" ? "succeeds" : "fails"} within its allowance`, async () => {
			const backend = new LockingBackend();
			const storage = new LockWaitStorage(backend);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage(assistantMessage("before the pending exact send"));
			await manager.flush();
			await storage.drain();
			const a = Object.assign(new Error("old drain error A"), { errno: "55P03" });
			const b = Object.assign(new Error("exact send error B"), { errno: "55P03" });
			const errors: Error[] = [];
			manager.onPersistenceError(failure => errors.push(failure));
			const ended: Array<{ at: number; outcome: unknown; attempts: unknown }> = [];
			const log = (message: string, context?: Record<string, unknown>) => {
				if (message === LOCK_WAIT_ENDED)
					ended.push({ at: performance.now(), outcome: context?.outcome, attempts: context?.attempts });
			};
			const warn = spyOn(logger, "warn").mockImplementation(log);
			const info = spyOn(logger, "info").mockImplementation(log);
			const error = spyOn(logger, "error").mockImplementation(() => {});
			const oldDrain = Promise.withResolvers<void>();
			const finalResponse = Promise.withResolvers<void>();
			const append = backend.append.bind(backend);
			const sends: Array<{ at: number; content: string }> = [];
			backend.append = async (...args) => {
				sends.push({ at: performance.now(), content: args[1] });
				if (sends.length === 1) {
					try {
						await append(...args);
					} catch {
						throw a;
					}
					return;
				}
				if (sends.length === 2) {
					await finalResponse.promise;
					if (final === "failure") throw b;
				}
				return append(...args);
			};
			const drain = storage.drain.bind(storage);
			let holdDrain = true;
			let drainCaptured = false;
			let drainReleased = false;
			let staleFailure: unknown;
			storage.drain = async path => {
				if (!holdDrain) return drain(path);
				holdDrain = false;
				const failure = await drain(path).then(
					() => undefined,
					(reason: unknown) => reason,
				);
				staleFailure = failure;
				drainCaptured = true;
				await oldDrain.promise;
				drainReleased = true;
				if (failure !== undefined) throw failure;
			};
			const outcomes: Record<string, unknown> = {};
			const callbacks: string[] = [];
			vi.useFakeTimers();
			const start = performance.now();
			backend.writes.length = 0;
			try {
				backend.locked = true;
				manager.appendCustomEntry("lock-wait-test", { from: "entry carried by exact B" });
				trackOutcome(outcomes, "old flush", manager.flush());
				await advanceTo(start, OPENED + 20);
				expect({
					drainCaptured,
					staleFailure,
					sends: sends.length,
					outcomes,
					ended,
					errors,
				}).toEqual({ drainCaptured: true, staleFailure: a, sends: 1, outcomes: {}, ended: [], errors: [] });
				expect(staleFailure).toBe(a);
				backend.unlock();
				trackOutcome(outcomes, "ensure", manager.ensureOnDisk());
				trackOutcome(
					outcomes,
					"atomic",
					manager.appendEntriesAtomically(() => {
						callbacks.push("atomic");
						manager.appendCustomEntry("after-exact-success", { from: "callback after exact B succeeds" });
					}),
				);
				await advanceTo(start, EXPIRY + 100);
				expect({
					sends: sends.length,
					exactBody: sends[1]?.content.includes("entry carried by exact B"),
					drainReleased,
					outcomes,
					ended,
					errors,
				}).toEqual({ sends: 2, exactBody: true, drainReleased: false, outcomes: {}, ended: [], errors: [] });
				oldDrain.resolve();
				await advanceTo(start, EXPIRY + 200);
				expect({
					drainReleased,
					outcomes,
					callbacks,
					ended,
					errors,
					failure: manager.getPersistenceFailure(),
					stored: [...backend.files.values()].join("").split("entry carried by exact B").length - 1,
				}).toEqual({
					drainReleased: true,
					outcomes: {},
					callbacks: [],
					ended: [],
					errors: [],
					failure: undefined,
					stored: 0,
				});
				finalResponse.resolve();
				await settleMicrotasks();
				await advanceTo(start, EXPIRY + 500);
				const content = [...backend.files.values()].join("");
				expect({
					outcomes,
					callbacks,
					ended: ended.map(event => ({
						at: Math.round(event.at - start),
						outcome: event.outcome,
						attempts: event.attempts,
					})),
					errors,
					stored: content.split("entry carried by exact B").length - 1,
					callbackStored: content.split("callback after exact B succeeds").length - 1,
					failure: manager.getPersistenceFailure(),
				}).toEqual({
					outcomes:
						final === "success"
							? { "old flush": "resolved", ensure: "resolved", atomic: "resolved" }
							: { ensure: b, atomic: b, "old flush": b },
					callbacks: final === "success" ? ["atomic"] : [],
					ended: [{ at: EXPIRY + 200, outcome: final === "success" ? "landed" : "expired", attempts: 2 }],
					errors: final === "success" ? [] : [b],
					stored: final === "success" ? 1 : 0,
					callbackStored: final === "success" ? 1 : 0,
					failure: final === "success" ? undefined : b,
				});
				if (final === "failure") {
					expect(outcomes["old flush"]).toBe(b);
					expect(outcomes.ensure).toBe(b);
					expect(outcomes.atomic).toBe(b);
					expect(errors[0]).toBe(b);
					backend.append = append;
					await manager.flush();
					expect([...backend.files.values()].join("").split("entry carried by exact B").length - 1).toBe(1);
				}
			} finally {
				oldDrain.resolve();
				finalResponse.resolve();
				backend.append = append;
				storage.drain = drain;
				backend.unlock();
				try {
					await advanceTo(start, EXPIRY + FENCE_MS + 1000);
					const closing = manager.close().catch(() => undefined);
					await advanceTo(start, EXPIRY + FENCE_MS + 1250);
					await closing;
				} finally {
					vi.useRealTimers();
					warn.mockRestore();
					info.mockRestore();
					error.mockRestore();
				}
			}
		});
	}

	it("reports final send error B to flush ensure and atomic preflight and preserves it across stale drain A and fresh failure C", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before distinct failures"));
		await manager.flush();
		await storage.drain();
		const a = Object.assign(new Error("initial lock error A"), { errno: "55P03" });
		const b = Object.assign(new Error("final send error B"), { errno: "55P03" });
		const c = new Error("fresh failure C");
		const errors: Error[] = [];
		manager.onPersistenceError(failure => errors.push(failure));
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const finalResponse = Promise.withResolvers<void>();
		const oldDrain = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		let attempts = 0;
		backend.append = async (...args) => {
			try {
				await append(...args);
			} catch {
				if (++attempts === 1) throw a;
				await finalResponse.promise;
				throw b;
			}
		};
		const drain = storage.drain.bind(storage);
		let holdDrain = false;
		let draining = false;
		let staleDrainFailure: unknown;
		storage.drain = async path => {
			if (!holdDrain) return drain(path);
			holdDrain = false;
			const failure = await drain(path).then(
				() => undefined,
				(reason: unknown) => reason,
			);
			draining = true;
			staleDrainFailure = failure;
			await oldDrain.promise;
			if (failure !== undefined) throw failure;
		};
		const outcomes: Record<string, unknown> = {};
		const callbacks: string[] = [];
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.locked = true;
			manager.appendCustomEntry("lock-wait-test", { from: "retained through error B" });
			await advanceTo(start, OPENED + 20);
			trackOutcome(outcomes, "flush", manager.flush());
			trackOutcome(outcomes, "ensure", manager.ensureOnDisk());
			trackOutcome(
				outcomes,
				"atomic",
				manager.appendEntriesAtomically(() => {
					callbacks.push("must not run");
				}),
			);
			await advanceTo(start, EXPIRY + 100);
			expect({ attempts, outcomes, errors }).toEqual({ attempts: 2, outcomes: {}, errors: [] });
			holdDrain = true;
			finalResponse.resolve();
			await advanceTo(start, EXPIRY + 150);
			expect({
				ensure: outcomes.ensure,
				atomic: outcomes.atomic,
				flush: outcomes.flush,
				failure: manager.getPersistenceFailure(),
				errors,
				callbacks,
				draining,
			}).toEqual({
				ensure: b,
				atomic: b,
				flush: undefined,
				failure: b,
				errors: [b],
				callbacks: [],
				draining: true,
			});
			expect(staleDrainFailure).toBe(a);
			expect(manager.getPersistenceFailure()).toBe(b);
			expect(errors[0]).toBe(b);
			backend.unlock();
			backend.append = append;
			manager.appendCustomEntry("lock-wait-test", { from: "fresh recovery after B" });
			await settleMicrotasks();
			await drain().catch(() => undefined);
			expect(manager.getPersistenceFailure()).toBeUndefined();
			backend.append = async () => {
				throw c;
			};
			manager.appendCustomEntry("lock-wait-test", { from: "fresh failure after B" });
			await settleMicrotasks();
			expect({ failure: manager.getPersistenceFailure(), errors }).toEqual({ failure: c, errors: [b, c] });
			oldDrain.resolve();
			await advanceTo(start, EXPIRY + 200);
			expect({ outcomes, callbacks }).toEqual({ outcomes: { ensure: b, atomic: b, flush: b }, callbacks: [] });
			expect(outcomes.flush).toBe(b);
			expect(outcomes.ensure).toBe(b);
			expect(outcomes.atomic).toBe(b);
		} finally {
			finalResponse.resolve();
			oldDrain.resolve();
			backend.append = append;
			backend.unlock();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("uses saved error B for a flush lock holder even when a stale failure replaces its live latch", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		const reportFailure = captureBackgroundFailure(storage);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before holder failure"));
		await manager.flush();
		await storage.drain();
		const a = Object.assign(new Error("holder initial error A"), { errno: "55P03" });
		const b = Object.assign(new Error("holder final error B"), { errno: "55P03" });
		const errors: Error[] = [];
		manager.onPersistenceError(failure => errors.push(failure));
		let staleReported = false;
		const warn = spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (message !== LOCK_WAIT_ENDED || context?.outcome !== "expired") return;
			queueMicrotask(() => {
				reportFailure(a);
				staleReported = true;
			});
		});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const initialResponse = Promise.withResolvers<void>();
		const finalResponse = Promise.withResolvers<void>();
		const releaseConfirmation = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		let attempts = 0;
		backend.append = async (...args) => {
			if (++attempts === 1) {
				await initialResponse.promise;
				throw a;
			}
			try {
				await append(...args);
			} catch {
				await finalResponse.promise;
				throw b;
			}
		};
		let expectingHolderFlush = false;
		let holderFlushEntered = false;
		const openWriter = storage.openWriter.bind(storage);
		storage.openWriter = (...args) => {
			const writer = openWriter(...args);
			const appendSync = writer.appendSync?.bind(writer);
			let submitted = false;
			if (appendSync) {
				writer.appendSync = line => {
					appendSync(line);
					submitted = true;
				};
			}
			const flush = writer.flush.bind(writer);
			writer.flush = () => {
				const confirmsAppend = submitted;
				submitted = false;
				if (expectingHolderFlush && !confirmsAppend) holderFlushEntered = true;
				const confirmation = flush();
				if (!confirmsAppend) return confirmation;
				return confirmation.catch(async failure => {
					if (failure === b) await releaseConfirmation.promise;
					throw failure;
				});
			};
			return writer;
		};
		const outcomes: Record<string, unknown> = {};
		const callbacks: string[] = [];
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.locked = true;
			manager.appendCustomEntry("lock-wait-test", { from: "holder pending entry" });
			await settleMicrotasks();
			expectingHolderFlush = true;
			trackOutcome(
				outcomes,
				"holder",
				manager.appendEntriesAtomically(() => {
					callbacks.push("must not run");
				}),
			);
			await settleMicrotasks();
			expect({ holderFlushEntered, attempts, outcomes, callbacks }).toEqual({
				holderFlushEntered: true,
				attempts: 1,
				outcomes: {},
				callbacks: [],
			});
			reportFailure(a);
			await advanceTo(start, 100);
			initialResponse.resolve();
			await advanceTo(start, WINDOW_MS + 100);
			expect({ attempts, outcomes, errors, staleReported }).toEqual({
				attempts: 2,
				outcomes: {},
				errors: [],
				staleReported: false,
			});
			finalResponse.resolve();
			await advanceTo(start, WINDOW_MS + 150);
			expect({ outcomes, errors, callbacks, staleReported }).toEqual({
				outcomes: {},
				errors: [],
				callbacks: [],
				staleReported: false,
			});
			releaseConfirmation.resolve();
			await advanceTo(start, WINDOW_MS + 200);
			expect({ outcomes, errors, callbacks, staleReported }).toEqual({
				outcomes: { holder: b },
				errors: [b],
				callbacks: [],
				staleReported: true,
			});
			expect(outcomes.holder).toBe(b);
			expect(errors[0]).toBe(b);
		} finally {
			initialResponse.resolve();
			finalResponse.resolve();
			releaseConfirmation.resolve();
			backend.append = append;
			backend.unlock();
			try {
				await advanceTo(start, WINDOW_MS + FENCE_MS + 1000);
				const closing = manager.close().catch(() => undefined);
				await advanceTo(start, WINDOW_MS + FENCE_MS + 1250);
				await closing;
			} finally {
				vi.useRealTimers();
				warn.mockRestore();
				info.mockRestore();
				error.mockRestore();
			}
		}
	});

	it("does not replace the decided error A when a final response B arrives after the settle allowance", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		Object.defineProperty(storage, "lockWaitSettleMs", { value: 700 });
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before response after decision"));
		await manager.flush();
		await storage.drain();
		const a = Object.assign(new Error("decided error A"), { errno: "55P03" });
		const b = Object.assign(new Error("response after decision B"), { errno: "55P03" });
		const errors: Error[] = [];
		manager.onPersistenceError(failure => errors.push(failure));
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const finalResponse = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		let attempts = 0;
		backend.append = async (...args) => {
			try {
				await append(...args);
			} catch {
				if (++attempts === 1) throw a;
				await finalResponse.promise;
				throw b;
			}
		};
		const outcomes: Record<string, unknown> = {};
		const callbacks: string[] = [];
		vi.useFakeTimers();
		const start = performance.now();
		try {
			backend.locked = true;
			manager.appendCustomEntry("lock-wait-test", { from: "retained after settled decision" });
			await advanceTo(start, OPENED + 20);
			trackOutcome(outcomes, "flush", manager.flush());
			trackOutcome(outcomes, "ensure", manager.ensureOnDisk());
			trackOutcome(
				outcomes,
				"atomic",
				manager.appendEntriesAtomically(() => {
					callbacks.push("must not run");
				}),
			);
			await advanceTo(start, EXPIRY + 800);
			expect({ attempts, ensure: outcomes.ensure, atomic: outcomes.atomic, flush: outcomes.flush, errors }).toEqual({
				attempts: 2,
				ensure: a,
				atomic: a,
				flush: undefined,
				errors: [a],
			});
			expect(outcomes.ensure).toBe(a);
			expect(outcomes.atomic).toBe(a);
			expect(manager.getPersistenceFailure()).toBe(a);
			expect(errors[0]).toBe(a);
			finalResponse.resolve();
			await advanceTo(start, EXPIRY + 900);
			expect({ outcomes, errors }).toEqual({ outcomes: { ensure: a, atomic: a, flush: a }, errors: [a] });
			expect(outcomes.flush).toBe(a);
			expect(outcomes.ensure).toBe(a);
			expect(outcomes.atomic).toBe(a);
			expect(callbacks).toEqual([]);
		} finally {
			finalResponse.resolve();
			backend.append = append;
			backend.unlock();
			await settleMicrotasks();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("paces due no-write timer turns and preserves eligibility across not-due holders and stale timers", async () => {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		const reportFailure = captureBackgroundFailure(storage);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage("before no-write turns"));
		await manager.flush();
		await storage.drain();
		manager.appendCustomEntry("lock-wait-test", { from: "open background error writer" });
		await manager.flush();
		await storage.drain();
		const ended: Array<{ attempts: unknown; outcome: unknown }> = [];
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (message === LOCK_WAIT_ENDED) ended.push({ attempts: context?.attempts, outcome: context?.outcome });
		});
		const error = spyOn(logger, "error").mockImplementation(() => {});
		const held = Promise.withResolvers<void>();
		const writeFull = backend.writeFull.bind(backend);
		let publishing = false;
		backend.writeFull = async (...args) => {
			publishing = true;
			await held.promise;
			return writeFull(...args);
		};
		let lockTurns = 0;
		Object.defineProperty(storage, "defersSyncPublish", {
			get() {
				lockTurns++;
				return true;
			},
		});
		const outcomes: Record<string, unknown> = {};
		vi.useFakeTimers();
		const start = performance.now();
		const timers = spyOn(globalThis, "setTimeout");
		backend.writes.length = 0;
		try {
			trackOutcome(outcomes, "rewrite", manager.rewriteEntries());
			await settleMicrotasks();
			expect(publishing).toBe(true);
			manager.appendCustomEntry("lock-wait-test", { from: "tail after no-write turns" });
			reportFailure(Object.assign(new Error("background lock wait"), { errno: "55P03" }));
			const staleTimer = timers.mock.calls.find(([, delay]) => delay === 250)?.[0];
			if (typeof staleTimer !== "function") throw new Error("The window has no resend timer callback.");
			const before = lockTurns;
			await advanceTo(start, 1100);
			const noWorkTurns = lockTurns - before;
			const immediateTimers = timers.mock.calls.filter(([, delay]) => Number(delay) < 250).length;
			trackOutcome(
				outcomes,
				"holder",
				manager.appendEntriesAtomically(() => "holder completed"),
			);
			await settleMicrotasks();
			await advanceTo(start, 1150);
			held.resolve();
			await advanceTo(start, 1400);
			expect({
				boundedTurns: noWorkTurns <= 4,
				immediateTimers,
				tailSends: backend.writes
					.filter(write => write.kind === "append")
					.map(write => Math.round(write.at - start)),
				ended,
				outcomes,
				tail: [...backend.files.values()].join("").split("tail after no-write turns").length - 1,
			}).toEqual({
				boundedTurns: true,
				immediateTimers: 0,
				tailSends: [1250],
				ended: [{ attempts: 2, outcome: "landed" }],
				outcomes: { rewrite: "resolved", holder: "resolved" },
				tail: 1,
			});
			const secondPublish = Promise.withResolvers<void>();
			let secondPublishing = false;
			backend.writeFull = async (...args) => {
				secondPublishing = true;
				await secondPublish.promise;
				return writeFull(...args);
			};
			try {
				trackOutcome(outcomes, "second rewrite", manager.rewriteEntries());
				await settleMicrotasks();
				expect(secondPublishing).toBe(true);
				manager.appendCustomEntry("lock-wait-test", { from: "tail after stale timer" });
				reportFailure(Object.assign(new Error("next window lock wait"), { errno: "55P03" }));
				await advanceTo(start, 1500);
				const timersBeforeStale = timers.mock.calls.length;
				const writesBeforeStale = backend.writes.length;
				const turnsBeforeStale = lockTurns;
				staleTimer();
				await settleMicrotasks();
				expect({
					timers: timers.mock.calls.length - timersBeforeStale,
					writes: backend.writes.length - writesBeforeStale,
					turns: lockTurns - turnsBeforeStale,
				}).toEqual({ timers: 0, writes: 0, turns: 0 });
				secondPublish.resolve();
				await advanceTo(start, 1700);
				expect({
					tailSends: backend.writes
						.filter(write => write.kind === "append")
						.map(write => Math.round(write.at - start)),
					ended,
					secondRewrite: outcomes["second rewrite"],
					tail: [...backend.files.values()].join("").split("tail after stale timer").length - 1,
				}).toEqual({
					tailSends: [1250, 1650],
					ended: [
						{ attempts: 2, outcome: "landed" },
						{ attempts: 2, outcome: "landed" },
					],
					secondRewrite: "resolved",
					tail: 1,
				});
			} finally {
				secondPublish.resolve();
			}
		} finally {
			held.resolve();
			await settleMicrotasks();
			timers.mockRestore();
			vi.useRealTimers();
			warn.mockRestore();
			info.mockRestore();
			error.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("keeps the window's rules in every ordering of opening, timer, holder, outside flush, atomic append, unlock and expiry", async () => {
		const all = orderings();
		const failed: string[] = [];
		for (const order of all) {
			const found = await violations(order);
			if (found.length > 0) failed.push(`${order.join(" < ")}: ${found.join("; ")}`);
		}
		expect({ orderings: all.length, failed: failed.length, first: failed.slice(0, 8) }).toEqual({
			orderings: 1260,
			failed: 0,
			first: [],
		});
	}, 120_000);
});

/** What storage and the session say of a change no append carries, and of the entry appended behind it. */
interface OwedState {
	change: boolean;
	behind: number;
	unsaved: boolean;
	failure: string | undefined;
}

const LOCK_TIMEOUT = "canceling statement due to lock timeout";
const SAVED: OwedState = { change: true, behind: 1, unsaved: false, failure: undefined };
const REPORTED: OwedState = { change: false, behind: 0, unsaved: true, failure: LOCK_TIMEOUT };

/**
 * A session with one stored turn on a store whose writes can meet a lock, on the fake clock, which starts at 0 here;
 * disposing it lets the lock go and closes the session.
 */
class OwedRig implements AsyncDisposable {
	readonly errors: string[] = [];
	readonly #start: number;
	readonly #outcomes: Record<string, unknown> = {};
	readonly #logs = (["warn", "info", "error"] as const).map(level =>
		spyOn(logger, level).mockImplementation(() => {}),
	);

	private constructor(
		readonly backend: LockingBackend,
		readonly storage: LockWaitStorage,
		readonly manager: SessionManager,
		private readonly turn: string,
	) {
		manager.onPersistenceError(error => this.errors.push(error.message));
		backend.writes.length = 0;
		vi.useFakeTimers();
		this.#start = performance.now();
	}

	static async open(): Promise<OwedRig> {
		const backend = new LockingBackend();
		const storage = new LockWaitStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const turn = manager.appendMessage(assistantMessage("as first stored"));
		await manager.flush();
		await storage.drain();
		return new OwedRig(backend, storage, manager, turn);
	}

	/** Edit the stored turn in place, and ask for the rewrite that carries it. */
	edit(): Promise<void> {
		this.manager.updateEntryBody(this.turn, entry => {
			if (entry.type === "message" && entry.message.role === "assistant")
				entry.message.content = [{ type: "text", text: "edited in place" }];
		});
		return this.manager.rewriteEntries();
	}

	append(text: string): void {
		this.manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	}

	at(ms: number): Promise<void> {
		return advanceTo(this.#start, ms);
	}

	track(name: string, work: Promise<unknown>): void {
		trackOutcome(this.#outcomes, name, work);
	}

	/** How each call {@link track} followed ended: "resolved", or its error's message. */
	outcomes(): Record<string, unknown> {
		return Object.fromEntries(
			Object.entries(this.#outcomes).map(([name, end]) => [name, end instanceof Error ? end.message : end]),
		);
	}

	/** The kind of each write the store was asked for since the `from`th, in order. */
	writes(from = 0): Array<"append" | "full"> {
		return this.backend.writes.slice(from).map(write => write.kind);
	}

	state(holdsChange = (journal: string) => journal.includes("edited in place")): OwedState {
		const journal = this.backend.files.get(this.manager.getSessionFile() ?? "") ?? "";
		return {
			change: holdsChange(journal),
			behind: journal.split("behind the change").length - 1,
			unsaved: this.manager.holdsUnsavedChange(),
			failure: this.manager.getPersistenceFailure()?.message,
		};
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.backend.unlock();
		// A timer the fake clock armed never fires on the real one, so a window left open ends before the switch.
		await this.at(performance.now() - this.#start + WINDOW_MS + FENCE_MS * 2);
		vi.useRealTimers();
		for (const log of this.#logs) log.mockRestore();
		await this.manager.close().catch(() => undefined);
	}
}

// Each case ends with the change stored, or with its failure reported: never unsaved while a flush or close resolves.
describe("a change no append carries, behind a lock of its store", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const changes: Array<{
		change: string;
		make: (rig: OwedRig) => Promise<unknown>;
		holds: (journal: string) => boolean;
		before?: "append"[];
	}> = [
		{
			change: "an in-place edit",
			make: rig => {
				rig.backend.locked = true;
				return rig.edit();
			},
			holds: journal => journal.includes("edited in place"),
		},
		{
			change: "a header change",
			make: rig => {
				rig.backend.locked = true;
				return rig.manager.addWorkspaceDirectory("/another-root");
			},
			holds: journal => journal.includes('"/another-root"'),
		},
		{
			change: "a title its slot could not take",
			make: rig => {
				rig.backend.updateSessionTitle = async () => {
					rig.backend.locked = true;
					throw new Error("the slot was refused");
				};
				return rig.manager.setSessionName("the new title", "user");
			},
			holds: journal => (journal.split("\n")[0] ?? "").includes("the new title"),
			before: ["append"],
		},
		{
			change: "the header a move writes at its destination",
			make: rig => {
				const move = rig.backend.move.bind(rig.backend);
				rig.backend.move = async (...args) => {
					await move(...args);
					rig.backend.locked = true;
				};
				return rig.manager.moveTo("/moved-to", "/sessions/moved-to");
			},
			holds: journal => (journal.split("\n")[1] ?? "").includes('"cwd":"/moved-to"'),
		},
	];
	it.each(changes)(
		"sends the session whole until $change lands, when an entry arrives behind the refused write",
		async ({ make, holds, before = [] }) => {
			await using rig = await OwedRig.open();
			rig.track("change", make(rig));
			// A move reads the disk first, which the fake clock does not wait for.
			while (!rig.writes().includes("full")) await fs.stat(import.meta.path);
			await rig.at(500);
			rig.append("behind the change");
			await rig.at(OPENED + 50);
			rig.track("flush", rig.manager.flush());
			await rig.at(OPENED + 100);
			const whileLocked = { state: rig.state(holds), outcomes: rig.outcomes() };
			rig.backend.unlock();
			await rig.at(TIMER + 100);
			expect({
				whileLocked,
				outcomes: rig.outcomes(),
				state: rig.state(holds),
				errors: rig.errors,
				writes: rig.writes(),
			}).toEqual({
				whileLocked: {
					state: { ...REPORTED, failure: undefined },
					outcomes: { change: LOCK_TIMEOUT },
				},
				outcomes: { change: LOCK_TIMEOUT, flush: "resolved" },
				state: SAVED,
				errors: [],
				writes: [...before, "full", "full"],
			});
		},
	);

	const triggers: Array<{ trigger: string; send: (rig: OwedRig) => void }> = [
		{ trigger: "its next append", send: rig => rig.append("after the lock") },
		{ trigger: "a flush", send: rig => rig.track("sent by", rig.manager.flush()) },
		{ trigger: "its close", send: rig => rig.track("sent by", rig.manager.close()) },
		{
			trigger: "another session's write",
			send: rig => {
				const other = SessionManager.create("/cwd", "/sessions/other", rig.storage);
				other.appendMessage(assistantMessage("another session's turn"));
			},
		},
	];
	it.each(triggers)(
		"reports an in-place edit a lock kept out for a whole window, refuses a flush while it is unsaved, and stores it with $trigger once the lock goes",
		async ({ send }) => {
			await using rig = await OwedRig.open();
			rig.backend.locked = true;
			rig.track("edit", rig.edit());
			await rig.at(500);
			rig.append("behind the change");
			await rig.at(EXPIRY + FENCE_MS + 100);
			const expired = { state: rig.state(), errors: [...rig.errors], writes: rig.writes() };
			rig.track("flush behind the lock", rig.manager.flush());
			await rig.at(EXPIRY + FENCE_MS * 2 + 200);
			expect({ expired, outcomes: rig.outcomes(), state: rig.state() }).toEqual({
				expired: { state: REPORTED, errors: [LOCK_TIMEOUT], writes: ["full", "full", "full"] },
				outcomes: { edit: LOCK_TIMEOUT, "flush behind the lock": LOCK_TIMEOUT },
				state: REPORTED,
			});
			rig.backend.unlock();
			send(rig);
			await rig.at(EXPIRY + FENCE_MS * 2 + 600);
			expect({ state: rig.state(), sentBy: rig.outcomes()["sent by"] ?? "resolved" }).toEqual({
				state: SAVED,
				sentBy: "resolved",
			});
		},
	);

	it("rejects a flush while an in-place edit a lock refused is owed, although every entry is stored", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track("edit", rig.edit());
		await rig.at(OPENED + 50);
		rig.track("flush behind the lock", rig.manager.flush());
		await rig.at(OPENED + FENCE_MS + 100);
		const refused = rig.state();
		rig.backend.unlock();
		rig.track("flush", rig.manager.flush());
		await rig.at(OPENED + FENCE_MS + 200);
		expect({ refused, outcomes: rig.outcomes(), state: rig.state(), errors: rig.errors }).toEqual({
			refused: REPORTED,
			outcomes: { edit: LOCK_TIMEOUT, "flush behind the lock": LOCK_TIMEOUT, flush: "resolved" },
			state: { ...SAVED, behind: 0 },
			errors: [LOCK_TIMEOUT],
		});
	});

	it("sends the session whole from a window a refused append opened, once an in-place edit made inside it is refused too", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.append("behind the change");
		await rig.at(OPENED + 50);
		rig.track("edit", rig.edit());
		await rig.at(OPENED + FENCE_MS + 100);
		rig.track("flush", rig.manager.flush());
		rig.backend.unlock();
		await rig.at(OPENED + FENCE_MS + 500);
		expect({
			outcomes: rig.outcomes(),
			state: rig.state(),
			errors: rig.errors,
			writes: rig.writes(),
		}).toEqual({
			outcomes: { edit: LOCK_TIMEOUT, flush: "resolved" },
			state: SAVED,
			errors: [],
			writes: ["append", "full", "full"],
		});
	});

	it("keeps a window open for an in-place edit once its own send stored every entry", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.append("behind the change");
		await rig.at(TIMER + 50);
		rig.track("edit", rig.edit());
		await rig.at(TIMER + 150);
		// The window's append lands, and the rewrite behind it meets the lock again.
		rig.backend.unlock();
		rig.backend.locked = true;
		await rig.at(TIMER + 150 + FENCE_MS + 50);
		const refused = { outcomes: rig.outcomes(), state: rig.state(), errors: [...rig.errors] };
		rig.track("flush", rig.manager.flush());
		rig.backend.unlock();
		await rig.at(TIMER + 150 + FENCE_MS + 300);
		expect({ refused, outcomes: rig.outcomes(), state: rig.state(), writes: rig.writes() }).toEqual({
			refused: {
				outcomes: { edit: LOCK_TIMEOUT },
				state: { ...REPORTED, behind: 1, failure: undefined },
				errors: [],
			},
			outcomes: { edit: LOCK_TIMEOUT, flush: "resolved" },
			state: SAVED,
			writes: ["append", "append", "full", "full"],
		});
	});

	it("stores the title slot of a rename made inside a window with the window's next send", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.append("behind the change");
		await rig.at(OPENED + 50);
		rig.track("rename", rig.manager.setSessionName("the new title", "user"));
		rig.track("flush", rig.manager.flush());
		rig.backend.unlock();
		await rig.at(TIMER + 100);
		expect({
			outcomes: rig.outcomes(),
			state: rig.state(journal => (journal.split("\n")[0] ?? "").includes("the new title")),
			writes: rig.writes(),
		}).toEqual({
			outcomes: { rename: "resolved", flush: "resolved" },
			state: SAVED,
			writes: ["append", "full"],
		});
	});

	it("sends a refused append alone while a title slot from before the window waits for the next full rewrite", async () => {
		await using rig = await OwedRig.open();
		const landing = Promise.withResolvers<void>();
		const writeFull = rig.backend.writeFull.bind(rig.backend);
		rig.backend.writeFull = async (...args) => {
			await landing.promise;
			return writeFull(...args);
		};
		rig.track("rewrite", rig.manager.rewriteEntries());
		await rig.at(10);
		// A rename while a rewrite is on its way appends its entry after it, and leaves its slot to the next one.
		rig.track("rename", rig.manager.setSessionName("the new title", "user"));
		landing.resolve();
		await rig.at(50);
		const sent = rig.backend.writes.length;
		rig.backend.locked = true;
		rig.append("behind the change");
		await rig.at(50 + OPENED + 50);
		rig.backend.unlock();
		rig.track("flush", rig.manager.flush());
		// The slot still owed keeps the append's landing from ending the window: its timer does, 250 ms later.
		await rig.at(50 + TIMER + 400);
		expect({ outcomes: rig.outcomes(), behind: rig.state().behind, writes: rig.writes(sent) }).toEqual({
			outcomes: { rewrite: "resolved", rename: "resolved", flush: "resolved" },
			behind: 1,
			writes: ["append", "append"],
		});
	});

	it("resolves a close called inside the window once one whole write stored the edit and the entry behind it", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track("edit", rig.edit());
		await rig.at(500);
		rig.append("behind the change");
		await rig.at(OPENED + 50);
		rig.track("close", rig.manager.close());
		await rig.at(OPENED + 100);
		const whileLocked = rig.outcomes();
		rig.backend.unlock();
		await rig.at(TIMER + 100);
		expect({ whileLocked, outcomes: rig.outcomes(), state: rig.state(), writes: rig.writes() }).toEqual({
			whileLocked: { edit: LOCK_TIMEOUT },
			outcomes: { edit: LOCK_TIMEOUT, close: "resolved" },
			state: SAVED,
			writes: ["full", "full"],
		});
	});

	it("keeps an entry that raced an atomic batch a lock kept out, reports it, and then owes only that entry's append", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track(
			"batch",
			rig.manager.appendEntriesAtomically(() => rig.manager.appendCustomEntry("batch", { text: "staged" })),
		);
		await rig.at(500);
		rig.append("behind the change");
		await rig.at(EXPIRY + FENCE_MS + 100);
		const expired = { outcomes: rig.outcomes(), state: rig.state(), errors: [...rig.errors] };
		rig.backend.unlock();
		const sent = rig.backend.writes.length;
		rig.track("flush", rig.manager.flush());
		await rig.at(EXPIRY + FENCE_MS + 300);
		expect({
			expired,
			flush: rig.outcomes().flush,
			state: rig.state(journal => !journal.includes("staged")),
			writes: rig.writes(sent),
		}).toEqual({
			expired: { outcomes: { batch: LOCK_TIMEOUT }, state: REPORTED, errors: [LOCK_TIMEOUT] },
			flush: "resolved",
			state: SAVED,
			writes: ["append"],
		});
	});

	it("holds nothing unsaved, and writes nothing more, once an atomic batch a lock kept out is rolled back", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track(
			"batch",
			rig.manager.appendEntriesAtomically(() => rig.manager.appendCustomEntry("batch", { text: "staged" })),
		);
		await rig.at(EXPIRY + FENCE_MS + 100);
		const sent = rig.backend.writes.length;
		rig.track("flush", rig.manager.flush());
		await rig.at(EXPIRY + FENCE_MS * 2 + 200);
		expect({
			outcomes: rig.outcomes(),
			unsaved: rig.manager.holdsUnsavedChange(),
			writes: rig.writes(sent),
		}).toEqual({ outcomes: { batch: LOCK_TIMEOUT, flush: "resolved" }, unsaved: false, writes: [] });
	});

	it("carries an edit a lock refused before it in an atomic batch's own whole write", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track("edit", rig.edit());
		await rig.at(OPENED + 50);
		const refused = rig.state();
		rig.backend.unlock();
		const sent = rig.backend.writes.length;
		rig.track(
			"batch",
			rig.manager.appendEntriesAtomically(() => rig.append("behind the change")),
		);
		await rig.at(OPENED + 200);
		expect({ refused, outcomes: rig.outcomes(), state: rig.state(), writes: rig.writes(sent) }).toEqual({
			refused: REPORTED,
			outcomes: { edit: LOCK_TIMEOUT, batch: "resolved" },
			state: SAVED,
			writes: ["full"],
		});
	});

	it("still owes an edit a lock refused after a move that was refused, and stores it", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track("edit", rig.edit());
		await rig.at(OPENED + 50);
		const refused = rig.state();
		rig.backend.unlock();
		rig.backend.move = async () => {
			throw new Error("the destination was refused");
		};
		rig.track("move", rig.manager.moveTo("/moved-to", "/sessions/moved-to"));
		await rig.at(OPENED + 200);
		expect({ refused, outcomes: rig.outcomes(), state: rig.state() }).toEqual({
			refused: REPORTED,
			outcomes: { edit: LOCK_TIMEOUT, move: "the destination was refused" },
			state: { ...SAVED, behind: 0 },
		});
	});

	it("still owes an edit a lock refused once a later send of it fails for another reason", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track("edit", rig.edit());
		await rig.at(OPENED + 50);
		rig.backend.unlock();
		const writeFull = rig.backend.writeFull.bind(rig.backend);
		rig.backend.writeFull = async () => {
			throw new Error("the connection was lost");
		};
		rig.append("behind the change");
		await rig.at(OPENED + 200);
		const failed = rig.state();
		rig.backend.writeFull = writeFull;
		rig.append("after the lost connection");
		rig.track("flush", rig.manager.flush());
		await rig.at(OPENED + 400);
		expect({ failed, outcomes: rig.outcomes(), state: rig.state() }).toEqual({
			failed: { ...REPORTED, failure: "the connection was lost" },
			outcomes: { edit: LOCK_TIMEOUT, flush: "resolved" },
			state: SAVED,
		});
	});

	it("owes nothing of a session it left: a new session's flush writes nothing and resolves", async () => {
		await using rig = await OwedRig.open();
		rig.backend.locked = true;
		rig.track("edit", rig.edit());
		await rig.at(OPENED + 50);
		const sent = rig.backend.writes.length;
		await rig.manager.newSession({ drop: true });
		rig.track("flush", rig.manager.flush());
		await rig.at(OPENED + FENCE_MS + 200);
		expect({ outcomes: rig.outcomes(), writes: rig.writes(sent) }).toEqual({
			outcomes: { edit: LOCK_TIMEOUT, flush: "resolved" },
			writes: [],
		});
	});
});
