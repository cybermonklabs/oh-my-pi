/**
 * A publish conditioned on "must hold nothing" (`expectedSize: null`) is an ownership decision:
 * `SessionManager.createWithSessionId` publishes the header that way so a launch that drew the same file name loses
 * there instead of taking the other launch's identical bytes for its own, and `createUncopiedMark` rests on the same
 * answer. A refusal whose answer is lost reaches the store as a transport error, not as SessionWriteConflictError; the
 * read-back of a failed publish must not then count the other launch's identical body as this write's.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

type Race = "identical-peer-then-refused" | "different-peer-then-refused" | "stored-then-answer-lost";

const REFUSAL_LOST = "connection reset before the answer arrived";

class RacingBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly titles = new Map<string, SessionTitleUpdate>();
	race: Race | undefined;
	conditions: Array<number | null | undefined> = [];

	async init(): Promise<void> {}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.files].map(([path, content]) => ({ path, size: Buffer.byteLength(content, "utf8"), mtimeMs: 0 }));
	}

	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return text === undefined ? null : { text, title: this.titles.get(path) };
	}

	async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[string, string, SessionStorageReadTitle]> {
		const bytes = Buffer.from(this.files.get(path) ?? "", "utf8");
		return [
			bytes.subarray(0, prefixBytes).toString("utf8"),
			suffixBytes > 0 ? bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString("utf8") : "",
			this.titles.get(path),
		];
	}

	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}

	async writeFull(
		path: string,
		content: string,
		_mtimeMs: number,
		_title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		this.conditions.push(expectedSize);
		const race = this.race;
		this.race = undefined;
		if (race === "identical-peer-then-refused" || race === "different-peer-then-refused") {
			// Another launch's header lands first; the store refuses this one ("must hold nothing"), and the refusal's
			// answer is lost on the way back (a dropped connection).
			this.files.set(path, race === "identical-peer-then-refused" ? content : `${content.trimEnd()} peer\n`);
			throw new Error(REFUSAL_LOST);
		}
		const current = this.files.get(path) ?? null;
		const actualSize = current === null ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new Error(`backend conflict for ${path}: expected ${expectedSize}, found ${actualSize}`);
		}
		this.files.set(path, content);
		if (race === "stored-then-answer-lost") throw new Error("the stored write's answer was lost");
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate, _mtimeMs: number): Promise<void> {
		this.titles.set(path, title);
	}

	async truncate(path: string, _mtimeMs: number): Promise<void> {
		this.files.set(path, "");
	}

	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}

	async move(src: string, dst: string, _mtimeMs: number): Promise<void> {
		const content = this.files.get(src);
		if (content === undefined) throw new Error(`ENOENT: ${src}`);
		this.files.delete(src);
		this.files.set(dst, content);
	}
}

const RECORD = { type: "session", version: 3, id: "same-id", timestamp: "2026-12-28T00:00:00.000Z", cwd: "/cwd" };
const HEADER = `${JSON.stringify(RECORD)}\n`;

async function publish(race: Race, expectedSize: number | null | undefined, seed?: string) {
	const backend = new RacingBackend();
	if (seed !== undefined) backend.files.set("s.jsonl", seed);
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	backend.race = race;
	const outcome = await storage
		.writeTextAtomic("s.jsonl", HEADER, expectedSize === undefined ? undefined : { expectedSize })
		.then(
			() => "landed",
			(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	return { outcome, conditions: backend.conditions, stored: backend.files.get("s.jsonl") };
}

describe("an exclusive create whose refusal answer was lost", () => {
	it("is not told it landed when the other launch's identical header is what a read-back would find", async () => {
		const result = await publish("identical-peer-then-refused", null);
		// The publish reached the backend with the "must hold nothing" condition, and the identical header is there.
		expect(result.conditions).toEqual([null]);
		expect(result.stored).toBe(HEADER);
		expect(result.outcome).toBe(`failed: ${REFUSAL_LOST}`);
	});

	it("control: a peer's different header fails the same publish", async () => {
		const result = await publish("different-peer-then-refused", null);
		expect(result.conditions).toEqual([null]);
		expect(result.outcome).toBe(`failed: ${REFUSAL_LOST}`);
	});

	it("control: a size-checked rewrite whose own stored answer was lost lands", async () => {
		const seed = "base-line\n";
		const result = await publish("stored-then-answer-lost", Buffer.byteLength(seed), seed);
		expect(result.conditions).toEqual([Buffer.byteLength(seed)]);
		expect(result.stored).toBe(HEADER);
		expect(result.outcome).toBe("landed");
	});
});
