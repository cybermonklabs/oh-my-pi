/**
 * `SessionManager.peekSessionInit`, the lock-free read of a subagent transcript's header and newest `session_init`,
 * reads what a resume reads: the header, the newest compaction's resume record and the entries from its cut on, and
 * the whole transcript only where a resume would. Its callers are the cold subagent revive and the Vibe runtime's
 * startup check of every stopped worker.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { vibeLifecycleReducer } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import { type VibeParentSession, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CountingStorage } from "./counting-storage";
import { assistant, FullReadStorage, KiB, MiB, rewriteCompaction, user } from "./resume-tail-fixture";

/** Text of about `bytes` bytes, distinct per `n`. */
function filler(n: number, bytes: number): string {
	const word = `pad${n} `;
	return word.repeat(Math.ceil(bytes / word.length)).slice(0, bytes);
}

/**
 * A subagent transcript of about `bytes` bytes at a new file under `dir`: its `session_init` (task `first`), request
 * and reply pairs of about 3.9 KB each, then, unless `compact` is false, a compaction that keeps the last 100 KB; and
 * with `initAfterCut`, a second `session_init` (task `second`) after it.
 */
async function subagentTranscript(
	dir: string,
	bytes: number,
	options: { compact?: boolean; initAfterCut?: boolean } = {},
): Promise<string> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendSessionInit({ systemPrompt: ["sub prompt"], task: "first", tools: ["read", "yield"] });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < bytes; n++) {
		const at = size();
		const message = n % 2 === 0 ? user(filler(n, 3800)) : assistant(filler(n, 3700), "anthropic");
		offsets.push({ id: manager.appendMessage(message), at });
	}
	if (options.compact !== false) {
		const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
		manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	}
	if (options.initAfterCut) {
		manager.appendSessionInit({ systemPrompt: ["sub prompt again"], task: "second", tools: ["read"] });
	}
	manager.appendMessage(user("the last request"));
	await manager.close();
	return file;
}

afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
});

describe("peekSessionInit", () => {
	for (const initAfterCut of [false, true]) {
		it(`reads a long compacted transcript from its cut, answering as a whole read (newest init ${initAfterCut ? "after" : "before"} the cut)`, async () => {
			using dir = TempDir.createSync("@omp-peek-partial-");
			const file = await subagentTranscript(dir.path(), 2 * MiB, { initAfterCut });
			const counting = new CountingStorage();
			const peek = await SessionManager.peekSessionInit(file, counting);
			const whole = await SessionManager.peekSessionInit(file, new FullReadStorage());
			expect(peek).toEqual(whole);
			expect(peek?.init?.task).toBe(initAfterCut ? "second" : "first");
			const size = (await fs.stat(file)).size;
			// The head and one suffix window of 512 KiB.
			expect(counting.bytesOf(file)).toBeLessThan(size / 2);
		}, 60_000);
	}

	it("reads a long transcript without a compaction whole, as a resume does", async () => {
		using dir = TempDir.createSync("@omp-peek-whole-");
		const file = await subagentTranscript(dir.path(), 1.25 * MiB, { compact: false });
		const counting = new CountingStorage();
		const peek = await SessionManager.peekSessionInit(file, counting);
		expect(peek).toEqual(await SessionManager.peekSessionInit(file, new FullReadStorage()));
		expect(peek?.init?.task).toBe("first");
		expect(counting.bytesOf(file)).toBeGreaterThanOrEqual((await fs.stat(file)).size);
	}, 60_000);

	it("reads the whole transcript where its compaction's resume record cannot answer, answering as a whole read", async () => {
		using dir = TempDir.createSync("@omp-peek-record-");
		const file = await subagentTranscript(dir.path(), 2 * MiB);
		const compaction = (await Bun.file(file).text())
			.split("\n")
			.filter(line => line.includes('"type":"compaction"'))
			.map((line): CompactionEntry => JSON.parse(line))
			.at(-1)!;
		// A record built under other reducers: the tail read finds the cut, and core.session-facts has no state to fold.
		await rewriteCompaction(file, compaction.id, entry => {
			const reducers = entry.resume!.reducers;
			reducers.digest = "0".repeat(reducers.digest.length);
		});
		const counting = new CountingStorage();
		const peek = await SessionManager.peekSessionInit(file, counting);
		expect(peek).toEqual(await SessionManager.peekSessionInit(file, new FullReadStorage()));
		expect(peek?.init?.task).toBe("first");
		expect(counting.bytesOf(file)).toBeGreaterThanOrEqual((await fs.stat(file)).size);
	}, 60_000);

	it("lets an interactive startup check its long stopped Vibe workers without reading a whole child", async () => {
		using dir = TempDir.createSync("@omp-peek-vibe-startup-");
		const parentFile = path.join(dir.path(), "parent.jsonl");
		const childDir = parentFile.slice(0, -".jsonl".length);
		await fs.mkdir(childDir, { recursive: true });
		const workers = ["StoppedA", "StoppedB", "StoppedC"];
		let total = 0;
		const state = vibeLifecycleReducer.init();
		let n = 0;
		const event = (id: string, fields: Record<string, unknown>) =>
			vibeLifecycleReducer.step(
				state,
				{
					type: "custom",
					customType: "vibe-session-lifecycle",
					id: `e${n}`,
					parentId: n === 0 ? null : `e${n - 1}`,
					timestamp: new Date(Date.UTC(2026, 10, 2, 0, 0, n++)).toISOString(),
					data: { version: 1, id, ownerId: MAIN_AGENT_ID, parentSessionId: "parent", ...fields },
				} as never,
				{ onPath: true },
			);
		for (const id of workers) {
			const generated = await subagentTranscript(dir.path(), 2 * MiB);
			const child = path.join(childDir, `${id}.jsonl`);
			await fs.rename(generated, child);
			total += (await fs.stat(child)).size;
			event(id, { action: "spawn", cli: "good", agent: "task", childSessionFile: `${id}.jsonl`, createdAt: 1 });
			event(id, { action: "tombstone", reason: "explicit-kill" });
		}
		const answer = vibeLifecycleReducer.read(vibeLifecycleReducer.bound!(state, 0), 0, {
			ownerId: MAIN_AGENT_ID,
			parentSessionId: "parent",
		});
		const counting = new CountingStorage();
		// The parent journal answers its lifecycle records from its own record; only the children are read here.
		const journal = {
			readReducer: () => answer,
			withHistory: <T>(read: () => T) => Promise.resolve(read()),
			getStorage: () => counting,
			getEntries: () => {
				throw new Error("the parent's entries are not read");
			},
			getBranch: () => {
				throw new Error("the parent's branch is not read");
			},
		};
		const parent = {
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => "parent",
			getSessionFile: () => parentFile,
			sessionManager: journal,
			settings: Settings.isolated(),
		} as unknown as VibeParentSession;
		await VibeSessionRegistry.global().rehydrate(parent);
		const childBytes = workers.reduce((sum, id) => sum + counting.bytesOf(path.join(childDir, `${id}.jsonl`)), 0);
		expect(workers.every(id => counting.bytesOf(path.join(childDir, `${id}.jsonl`)) > 0)).toBe(true);
		expect(childBytes).toBeLessThan(total / 2);
	}, 120_000);
});

/** Counting storage that runs `rewrite` once: after its first head read, or after its first window read. */
class RewritingStorage extends CountingStorage {
	rewritten = false;
	readonly #after: "head" | "window";
	readonly #rewrite: () => Promise<unknown>;

	constructor(after: "head" | "window", rewrite: () => Promise<unknown>) {
		super();
		this.#after = after;
		this.#rewrite = rewrite;
	}

	async #rewriteOnce(read: "head" | "window"): Promise<void> {
		if (this.rewritten || read !== this.#after) return;
		this.rewritten = true;
		await this.#rewrite();
	}

	override async readTextSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		const slices = await super.readTextSlices(file, prefixBytes, suffixBytes, keepBom);
		await this.#rewriteOnce("head");
		return slices;
	}

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		const chunks = super.readChunks(file, fromByte, view as "stored", maxBytes);
		const read = () => this.#rewriteOnce("window");
		return {
			async *[Symbol.asyncIterator]() {
				yield* chunks;
				await read();
			},
		};
	}
}

describe("peekSessionInit raced by a full rewrite of the session", () => {
	for (const after of ["head", "window"] as const) {
		it(`gives the answer of one stored state when the rewrite lands after the ${after} read`, async () => {
			using dir = TempDir.createSync("@omp-peek-race-");
			const file = await subagentTranscript(dir.path(), 2 * MiB, { initAfterCut: true });
			const before = await SessionManager.peekSessionInit(file, new FullReadStorage());
			// Another header and another newest session_init, after the cut, so a header of one state read with the
			// entries of the other gives an answer neither state holds.
			const rewritten = (await Bun.file(file).text())
				.split("\n")
				.map(line => {
					if (!line.startsWith("{")) return line;
					const entry: Record<string, unknown> = JSON.parse(line);
					if (entry.type === "session") {
						entry.cwd = path.join(dir.path(), "moved");
						entry.seanceSource = "/source/new.jsonl";
					}
					if (entry.type === "session_init" && entry.task === "second") entry.task = "rewritten";
					return JSON.stringify(entry);
				})
				.join("\n");
			const storage = new RewritingStorage(after, () => Bun.write(file, rewritten));
			const raced = await SessionManager.peekSessionInit(file, storage);
			expect(storage.rewritten).toBe(true);
			const now = await SessionManager.peekSessionInit(file, new FullReadStorage());
			expect(now).toMatchObject({ init: { task: "rewritten" }, seanceSource: "/source/new.jsonl" });
			expect(before).toMatchObject({ init: { task: "second" } });
			expect([before, now]).toContainEqual(raced);
		}, 60_000);
	}
});
