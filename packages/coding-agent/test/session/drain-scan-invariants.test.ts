/**
 * What the session scan a close runs must not miss, and what the mark on its rejection must not do to the error
 * it carries.
 *
 * Each row is about a write that is INVISIBLE to a look at what is queued: a session moved off a file named
 * otherwise than by its id, and a path whose write failed before the scan began and so holds nothing at all.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	markSessionScanReported,
	sessionScanFailure,
	sessionScanReported,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { nextTurn, until } from "../helpers/refusing-session-stores";

const ANSWER = "the line a subagent wrote last";

/** A map-backed store whose writes to `failing` fail, and whose appends to `held` wait for `release()`. */
class ProbeBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	/** Appends to this path wait until {@link release}. */
	held: string | undefined;
	/** Writes to this path fail with {@link failure}. */
	failing: string | undefined;
	failure: unknown = new Error("the store refused this write");
	#waiting = 0;
	#released = Promise.withResolvers<void>();

	waiting(): number {
		return this.#waiting;
	}

	release(): void {
		this.#released.resolve();
		this.#released = Promise.withResolvers<void>();
	}

	async #gate(file: string): Promise<void> {
		if (this.failing !== undefined && file === this.failing) throw this.failure;
		if (this.held === undefined || file !== this.held) return;
		this.#waiting++;
		try {
			await this.#released.promise;
		} finally {
			this.#waiting--;
		}
	}

	async init(): Promise<void> {}

	async loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return [...this.files].map(([path, text]) => ({
			path,
			size: Buffer.byteLength(text),
			mtimeMs: Date.now(),
		}));
	}

	async readFull(file: string): Promise<{ text: string; title: undefined } | null> {
		const text = this.files.get(file);
		return text === undefined ? null : { text, title: undefined };
	}

	async readSlices(file: string, prefix: number, suffix: number): Promise<[string, string, undefined]> {
		const text = this.files.get(file) ?? "";
		return [text.slice(0, prefix), suffix > 0 ? text.slice(-suffix) : "", undefined];
	}

	async writeFull(file: string, content: string): Promise<void> {
		await this.#gate(file);
		this.files.set(file, content);
	}

	async append(file: string, line: string): Promise<void> {
		await this.#gate(file);
		this.files.set(file, (this.files.get(file) ?? "") + line);
	}

	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {}

	async remove(files: string[]): Promise<void> {
		for (const file of files) this.files.delete(file);
	}

	async move(from: string, to: string): Promise<void> {
		const text = this.files.get(from);
		if (text !== undefined) {
			this.files.set(to, text);
			this.files.delete(from);
		}
	}
}

describe("the session scan a close runs", () => {
	it("waits for a subagent of a session moved off a file named otherwise than by its id", async () => {
		// If this regresses, a session resumed from `current.jsonl` and then moved to another directory leaves no
		// record of the key it moved OFF, its subagents' writes there are found by nothing, and the process that
		// exits after the close loses their last lines.
		const backend = new ProbeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeTextAtomic("/sessions/current.jsonl", "");
		const manager = await SessionManager.open("/sessions/current.jsonl", undefined, storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		manager.appendMessage(createAssistantMessage("an answer"));
		await manager.flush();
		const former = manager.getSessionFile() as string;
		expect(former).toBe("/sessions/current.jsonl");
		const worker = "/sessions/current/Worker.jsonl";
		await storage.writeTextAtomic(worker, "worker\n");
		await manager.moveTo("/moved");
		expect(manager.getSessionFile()).not.toBe(former);
		backend.held = worker;
		storage.openWriter(worker).appendSync?.(`${ANSWER}\n`);
		await until(() => backend.waiting() > 0, "the subagent's append reaching the backend");
		let returned = false;
		const closing = manager.close().then(
			() => {
				returned = true;
			},
			() => {
				returned = true;
			},
		);
		for (let turn = 0; turn < 500 && !returned; turn++) await nextTurn();
		const closedWhileHeld = returned;
		backend.release();
		await closing;
		expect({ closedWhileHeld, stored: (backend.files.get(worker) ?? "").includes(ANSWER) }).toEqual({
			closedWhileHeld: false,
			stored: true,
		});
	}, 30_000);
});

describe("the mark that says a scan finished", () => {
	it("carries a frozen failure instead of writing to it", () => {
		// If this regresses, a store that freezes its errors turns the write failure into a TypeError raised
		// inside the scan, and the caller is told about the wrong thing entirely.
		const frozen = Object.freeze(new Error("the store refused this write"));
		const marked = markSessionScanReported(frozen);
		expect({
			reported: sessionScanReported(marked),
			failure: sessionScanFailure(marked) === frozen,
			cause: marked.cause === frozen,
			untouched: Object.isFrozen(frozen),
		}).toEqual({ reported: true, failure: true, cause: true, untouched: true });
	});

	it("leaves an error it was never given alone, and says nothing about one raised elsewhere", () => {
		// A store that reuses one error object for every refusal: marking it once would make every later close
		// read a scan that STOPPED as one that finished, and give up a drain it still owes.
		const reused = new Error("the one error this store raises");
		markSessionScanReported(reused);
		expect({
			plain: sessionScanReported(reused),
			elsewhere: sessionScanReported(new Error("raised on another path")),
			failureOfPlain: sessionScanFailure(reused) === reused,
		}).toEqual({ plain: false, elsewhere: false, failureOfPlain: true });
	});
});
