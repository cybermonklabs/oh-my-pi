import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "../helpers/memory-session-backend";

const OWN = "/sessions/own.jsonl";
const MINUTE_MS = 60_000;
const STILL_WAITING = "Session store drain still waiting";

class GatedBackend extends MemoryBackend {
	readonly held = new Set<string>();
	readonly #gated: Array<{ path: string; open: () => void }> = [];

	releaseOldestOf(prefix: string): void {
		const at = this.#gated.findIndex(gate => gate.path.startsWith(prefix));
		if (at >= 0) this.#gated.splice(at, 1)[0]?.open();
	}

	releaseAll(): void {
		this.held.clear();
		for (const gate of this.#gated.splice(0)) gate.open();
	}

	async #wait(path: string): Promise<void> {
		if (!this.held.has(path)) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#gated.push({ path, open: resolve });
		await promise;
	}

	override async writeFull(path: string, content: string): Promise<void> {
		await this.#wait(path);
		return super.writeFull(path, content);
	}

	override async append(path: string, line: string): Promise<void> {
		await this.#wait(path);
		return super.append(path, line);
	}
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function store(): Promise<{ backend: GatedBackend; storage: IndexedSessionStorage }> {
	const backend = new GatedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

function captureLogs(): Array<{ message: string; fields: Record<string, unknown> }> {
	const lines: Array<{ message: string; fields: Record<string, unknown> }> = [];
	for (const level of ["debug", "info", "warn", "error"] as const) {
		vi.spyOn(logger, level).mockImplementation(((message: string, fields?: Record<string, unknown>) => {
			lines.push({ message, fields: fields ?? {} });
		}) as never);
	}
	return lines;
}

async function settleMicrotasks(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function holdFor(ms: number, eachSecond: () => void = () => {}): Promise<void> {
	for (let at = 0; at < ms; at += 1_000) {
		eachSecond();
		vi.advanceTimersByTime(1_000);
		await settleMicrotasks();
	}
}

function otherSessionsComeAndGo(backend: GatedBackend, storage: IndexedSessionStorage): () => void {
	let n = 0;
	const queue = () => {
		const path = `/sessions/other-${n}.jsonl`;
		backend.held.add(path);
		storage.writeTextSync(path, `{"type":"session","n":${n}}\n`);
		n++;
	};
	queue();
	return () => {
		queue();
		backend.releaseOldestOf("/sessions/other-");
	};
}

const saidOnceThenSlowly = (waitedMs: unknown[]) => waitedMs.length >= 1 && waitedMs.length <= 3;

function stillWaitingWaitedMs(lines: Array<{ message: string; fields: Record<string, unknown> }>): unknown[] {
	return lines.filter(line => line.message === STILL_WAITING).map(line => line.fields.waitedMs);
}

describe("a store wait held for a minute", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("says it still waits once, then only at a slower pace, while nothing else changes", async () => {
		const { backend, storage } = await store();
		const lines = captureLogs();
		backend.held.add(OWN);
		storage.writeTextSync(OWN, "own\n");
		vi.useFakeTimers();
		const draining = storage.drain(OWN);
		await settleMicrotasks();

		await holdFor(MINUTE_MS);
		const waitedMs = stillWaitingWaitedMs(lines);
		backend.releaseAll();
		vi.useRealTimers();
		await draining;

		expect(waitedMs).toSatisfy(saidOnceThenSlowly);
		expect(backend.sessions.get(OWN)).toBe("own\n");
	});

	it("says it still waits once, then only at a slower pace, while other sessions' writes come and go", async () => {
		const { backend, storage } = await store();
		const lines = captureLogs();
		backend.held.add(OWN);
		storage.writeTextSync(OWN, "own\n");
		vi.useFakeTimers();
		const churn = otherSessionsComeAndGo(backend, storage);
		const draining = storage.drain(OWN);
		await settleMicrotasks();

		await holdFor(MINUTE_MS, churn);
		const waitedMs = stillWaitingWaitedMs(lines);
		const othersLanded = [...backend.sessions.keys()].filter(path => path.startsWith("/sessions/other-")).length;
		backend.releaseAll();
		vi.useRealTimers();
		await draining;

		expect(othersLanded).toBeGreaterThanOrEqual(50);
		expect(waitedMs).toSatisfy(saidOnceThenSlowly);
		expect(backend.sessions.get(OWN)).toBe("own\n");
	});

	it("a close held by its subagent's write says it still waits once, then only at a slower pace", async () => {
		const { backend, storage } = await store();
		const manager = SessionManager.create("/cwd", "/sessions/own", storage);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		const file = manager.getSessionFile() as string;
		const child = `${file.slice(0, -".jsonl".length)}/Child.jsonl`;
		const lines = captureLogs();
		backend.held.add(child);
		storage.writeTextSync(child, '{"type":"session"}\n');
		vi.useFakeTimers();
		const churn = otherSessionsComeAndGo(backend, storage);
		let closed = false;
		const closing = manager.close().then(() => {
			closed = true;
		});
		await settleMicrotasks();

		await holdFor(MINUTE_MS, churn);
		const waitedMs = stillWaitingWaitedMs(lines);
		const closedWhileHeld = closed;
		backend.releaseAll();
		vi.useRealTimers();
		await closing;

		expect(closedWhileHeld).toBe(false);
		expect(waitedMs).toSatisfy(saidOnceThenSlowly);
		expect(backend.sessions.get(child)).toBe('{"type":"session"}\n');
	});
});

describe("a store wait held for 1,000 seconds", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("says it still waits at 10, 30, 70, 150 and 310 s, then every 5 minutes, and leaves no timer once it settles", async () => {
		const { backend, storage } = await store();
		const lines = captureLogs();
		backend.held.add(OWN);
		storage.writeTextSync(OWN, "own\n");
		vi.useFakeTimers();
		const timersBefore = vi.getTimerCount();
		const draining = storage.drain(OWN);
		await settleMicrotasks();

		await holdFor(1_000_000);
		const waitedMs = stillWaitingWaitedMs(lines);
		const timersWhileWaiting = vi.getTimerCount();
		backend.releaseAll();
		await draining;
		const timersAfter = vi.getTimerCount();
		vi.useRealTimers();

		expect(waitedMs).toEqual([10_000, 30_000, 70_000, 150_000, 310_000, 610_000, 910_000]);
		expect(timersWhileWaiting).toBe(timersBefore + 1);
		expect(timersAfter).toBe(timersBefore);
		expect(backend.sessions.get(OWN)).toBe("own\n");
	});
});
