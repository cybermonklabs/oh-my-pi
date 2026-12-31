/**
 * A write queued as a session store's exit wait ends. The wait looks at the store's queue a last time, finds it empty,
 * and cancels its registration, so that the next write registers it again. A write queued between the look and the
 * cancel finds the old registration still set, registers nothing, and the exit ends without waiting for it.
 *
 * The exit wait is postmortem's exit-only callback ({@link postmortem.register}); here `register` only records it, and
 * the test calls it as an exit would. The late write is queued at each microtask depth after the held first write is
 * let go, so the sweep crosses the end of the wait wherever it falls; no depth is hard-coded. It is queued with
 * `writeTextSync`, which, like a session's appends, goes straight into the path's queue and registers once.
 * `writeText` would register a second time when its backend write enters that queue a few microtasks later, which
 * covers the gap for that write alone.
 */
import { describe, expect, it, spyOn } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { postmortem } from "@oh-my-pi/pi-utils";

const HELD = "a write the exit waits for";
const LATE = "a write queued as the exit wait ends";
const LATE_PATH = "/sessions/-project-/late.jsonl";
/** How long the late write takes: it is still queued when the check runs, a few microtasks after the wait ended. */
const LATE_WRITE_MS = 25;
/** The microtask depths, after the first write is let go, at which the late write is queued. */
const DEPTHS = 60;
/**
 * The exit's bound starts at the first exit callback of the process and is 7 s. A sweep that runs past it reads a
 * spent bound, which ends a wait at once, so it must end well before.
 */
const SWEEP_LIMIT_MS = 5_000;

/** A map-backed store whose writes of a body that carries {@link HELD} wait, unsent, until `release()`. */
class HeldBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	/** Resolves when a held write reaches the backend. */
	readonly issued = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();

	release(): void {
		this.#released.resolve();
	}
	async #hold(body: string): Promise<void> {
		if (!body.includes(HELD)) return;
		this.issued.resolve();
		await this.#released.promise;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Array.from(this.files, ([file, text]) => ({
			path: file,
			size: Buffer.byteLength(text),
			mtimeMs: Date.now(),
		}));
	}
	async readFull(file: string): Promise<{ text: string; title: undefined } | null> {
		const text = this.files.get(file);
		return text === undefined ? null : { text, title: undefined };
	}
	async readSlices(file: string, prefix: number, suffix: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(file) ?? "");
		return [bytes.subarray(0, prefix).toString(), suffix > 0 ? bytes.subarray(-suffix).toString() : "", undefined];
	}
	async writeFull(file: string, content: string): Promise<void> {
		await this.#hold(content);
		this.files.set(file, content);
	}
	async append(file: string, line: string): Promise<void> {
		await this.#hold(line);
		this.files.set(file, (this.files.get(file) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {}
	async remove(files: string[]): Promise<void> {
		for (const file of files) this.files.delete(file);
	}
	async move(from: string, to: string): Promise<void> {
		const text = this.files.get(from);
		if (text !== undefined) this.files.set(to, text);
		this.files.delete(from);
	}
}

/** A {@link HeldBackend} whose write of {@link LATE} is slow. */
class SlowLateBackend extends HeldBackend {
	/** Whether the late write has reached the map. */
	lateStored = false;

	override async writeFull(file: string, content: string): Promise<void> {
		if (!content.includes(LATE)) return await super.writeFull(file, content);
		await Bun.sleep(LATE_WRITE_MS);
		await super.writeFull(file, content);
		this.lateStored = true;
	}
}

/**
 * How the late write is covered: the exit wait waited for it ("waited"), a registration that is not cancelled waits for
 * it ("rearmed"), or nothing does ("missed").
 */
type Cover = "waited" | "rearmed" | "missed";

async function lateWriteAtDepth(depth: number): Promise<Cover> {
	const registrations: { callback: (reason: postmortem.Reason) => void | Promise<void>; cancelled: boolean }[] = [];
	const register = spyOn(postmortem, "register").mockImplementation((_id, callback) => {
		const registration = { callback, cancelled: false };
		registrations.push(registration);
		return () => {
			registration.cancelled = true;
		};
	});
	try {
		const backend = new SlowLateBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.load({ paths: [LATE_PATH] });
		const first = storage.writeText("/sessions/-project-/first.jsonl", `${HELD}\n`);
		await backend.issued.promise;
		expect(registrations.map(registration => registration.cancelled)).toEqual([false]);
		const exitWait = registrations[0].callback(postmortem.Reason.EXIT);
		if (!exitWait) throw new Error("the exit wait found no queued write while the first write was held");
		let waitedForLate = false;
		const ended = exitWait.then(() => {
			waitedForLate = backend.lateStored;
		});
		backend.release();
		for (let hop = 0; hop < depth; hop++) await undefined;
		storage.writeTextSync(LATE_PATH, `${LATE}\n`);
		await ended;
		let cover: Cover;
		if (waitedForLate) cover = "waited";
		else if (backend.lateStored) {
			throw new Error(`depth ${depth}: the late write ended before the check; raise LATE_WRITE_MS`);
		} else cover = registrations.some(registration => !registration.cancelled) ? "rearmed" : "missed";
		await first;
		expect(await storage.readText(LATE_PATH)).toBe(`${LATE}\n`);
		return cover;
	} finally {
		register.mockRestore();
	}
}

describe("process exit while a write is queued as the store's exit wait ends", () => {
	it("waits for that write, or registers the wait again, at every microtask depth", async () => {
		// If this regresses, a write queued in the microtasks between the exit wait's last look at the queue and the
		// cancel of its registration registers nothing, and the exit ends without it. Before this change's review the wait
		// cancelled it in a `.finally` of the wait, a few microtasks after the look.
		const started = Date.now();
		const covers: Cover[] = [];
		for (let depth = 0; depth < DEPTHS; depth++) covers.push(await lateWriteAtDepth(depth));
		const sweptMs = Date.now() - started;
		const missed = covers.flatMap((cover, depth) => (cover === "missed" ? [depth] : []));
		// "waited" and "rearmed" both present: the sweep began before the wait's end and ran past it.
		expect({
			missed,
			waited: covers.includes("waited"),
			rearmed: covers.includes("rearmed"),
			withinBound: sweptMs < SWEEP_LIMIT_MS,
		}).toEqual({ missed: [], waited: true, rearmed: true, withinBound: true });
	});
});
