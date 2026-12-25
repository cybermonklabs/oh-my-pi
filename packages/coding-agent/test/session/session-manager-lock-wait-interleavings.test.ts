/**
 * Every ordering of the events around one lock-wait window of `SessionManager`, on a fake indexed store that holds a
 * row lock the way the SQL store's fence meets one, and on the fake clock: the window opening (the first write failing
 * at its fence), the window's timer coming due, a holder of the atomic persistence lock (an atomic append whose first
 * drain after it starts stays held for a while, so it holds that lock without driving the window), an outside
 * `flush()`, a second atomic append (as vibe's mode exit makes: custom entries and a mode change), the store's lock
 * going, and the window's expiry.
 *
 * The session's frontier lets its sends append, so every window send is an append here; the atomic appends' own
 * whole writes are full writes.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
