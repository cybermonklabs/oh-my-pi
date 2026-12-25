import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, SPILL_ID_LIMIT, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { paddedTranscript, raceAfterFirstChunk } from "../session/chunked-read-race";
import { openLeaseDb } from "../session/sql-session-lease-fixture";

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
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
	};
}

function spilledResult(artifactId: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "the head and tail of a long output" }],
		isError: false,
		details: { meta: { truncation: { direction: "middle", truncatedBy: "bytes", artifactId } } },
		timestamp: Date.now(),
	} as ToolResultMessage;
}

describe("spill ids of a session moved without its spill files", () => {
	// A store move carried a session's transcript but not the directory beside it. Its counter started over from
	// that directory's `local/`, so new spills took ids the transcript already linked to other output.
	it.each([
		{ form: "a spilled result's artifactId field", naming: () => spilledResult("6") },
		{ form: "a local://<id>.log link on a line of its own", naming: () => assistant("Full output:\nlocal://6.log") },
		{ form: "an older omp's artifact:// link", naming: () => assistant("Full output: artifact://6") },
	])(
		"gives a new spill an id past the highest the transcript names in $form",
		async ({ naming }) => {
			using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
			const session = SessionManager.create(tempDir.path(), tempDir.path());
			session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
			session.appendMessage(assistant("running it"));
			for (let id = 0; id <= 6; id++) expect(await session.saveArtifact(`output ${id}`)).toBe(String(id));
			session.appendMessage(naming());
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persistent session file");
			await session.close();
			await fs.rm(sessionFile.slice(0, -".jsonl".length), { recursive: true, force: true });

			const moved = await SessionManager.open(sessionFile, tempDir.path());
			try {
				expect(await moved.saveArtifact("new output")).toBe("7");
			} finally {
				await moved.close();
			}
			// Seven spills and two opens: up to 5.4 s when the devbox is loaded, past the 5 s default.
		},
		30_000,
	);

	it("gives a branch copied without its spills an id past the highest its kept path names", async () => {
		// `/btw` promotion copies the path to the leaf into a new session file, without the session's directory
		// (`createBranchedSession` without `copyArtifacts`): the new session's `local/` is empty.
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		try {
			session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
			session.appendMessage(assistant("running it"));
			for (let id = 0; id <= 6; id++) expect(await session.saveArtifact(`output ${id}`)).toBe(String(id));
			session.appendMessage(spilledResult("6"));
			const leafId = session.appendMessage(assistant("done"));
			await session.flush();
			const sourceFile = session.getSessionFile();
			const branchFile = session.createBranchedSession(leafId);
			expect(branchFile).toBeDefined();
			expect(branchFile).not.toBe(sourceFile);

			expect(await session.saveArtifact("new output")).toBe("7");
		} finally {
			await session.close();
		}
	});

	it("starts at the first id the directory leaves free when the transcript names no spill", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
		session.appendMessage(assistant("done; spills are where long outputs go, local://notes.md is mine"));
		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persistent session file");
		await session.close();

		const reopened = await SessionManager.open(sessionFile, tempDir.path());
		try {
			expect(await reopened.saveArtifact("first output")).toBe("0");
		} finally {
			await reopened.close();
		}
	});
});

/** A session on disk whose one user message names spill `id` and whose directory does not exist. */
async function naming(dir: string, id: string): Promise<{ file: string; sessionId: string }> {
	return namingWith(dir, `local://${id}.log`);
}

/** A session on disk whose one user message holds `link` and whose directory does not exist. */
async function namingWith(dir: string, link: string): Promise<{ file: string; sessionId: string }> {
	const source = SessionManager.create(dir, dir, new FileSessionStorage());
	await source.ensureOnDisk();
	source.appendMessage({ role: "user", content: `existing output: ${link}`, timestamp: Date.now() });
	await source.flush();
	const file = source.getSessionFile();
	if (!file) throw new Error("Expected a persistent session file");
	const sessionId = source.getSessionId();
	await source.close();
	return { file, sessionId };
}

describe("spill ids a link names in a spelling the local:// resolver normalizes", () => {
	it.each([
		["local:///0.log", "local:///0.log"],
		["local://./0.log", "local://./0.log"],
		["local://.//0.log", "local://.//0.log"],
		["local:/./0.log", "local:/./0.log"],
		["local://%2E/0.log", "local://%2E/0.log"],
		["local://.%2F0.log", "local://.%2F0.log"],
		["local://.\\0.log", "local://.\\0.log"],
		["local://0.log/", "local://0.log/"],
		["local:// then 560 `./` then 0.log", `local://${"./".repeat(560)}0.log`],
		["local:// then 5000 `./` then 0.log", `local://${"./".repeat(5000)}0.log`],
	])("gives no new spill the file %s resolves to", async (_spelling, link) => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await namingWith(tempDir.path(), link);
		const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const resolved = resolveLocalUrlToPath(InternalUrlRouter.instance().normalize(link), {
				getArtifactsDir: () => session.getArtifactsDir(),
				getSessionId: () => session.getSessionId(),
			});
			const id = await session.saveArtifact("new output");
			expect({ id, resolvesToNewSpill: resolved === (await session.getArtifactPath(id!)) }).toEqual({
				id: "1",
				resolvesToNewSpill: false,
			});
			expect(path.basename(resolved)).toBe("0.log");
			expect(await Bun.file(resolved).exists()).toBe(false);
		} finally {
			await session.close();
		}
	});
});

describe("spill ids of a session whose transcript cannot be read", () => {
	it("gives no spill an id until the transcript is read, then one past the ids it names", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "0");
		class FailingReadStore extends FileSessionStorage {
			failNext = false;
			override readChunks(target: string, fromByte?: number): AsyncIterable<Uint8Array> {
				if (this.failNext && path.resolve(target) === path.resolve(file)) {
					this.failNext = false;
					const failure = Object.assign(new Error("simulated read failure"), { code: "EIO" });
					return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(failure) }) };
				}
				return super.readChunks(target, fromByte);
			}
		}
		const store = new FailingReadStore();
		const session = await SessionManager.open(file, tempDir.path(), store, { suppressBreadcrumb: true });
		try {
			store.failNext = true;
			const given = [];
			for (let n = 0; n < 3; n++) given.push(await session.saveArtifact(`output ${n}`).catch(() => "refused"));
			expect(given).toEqual(["refused", "1", "2"]);
		} finally {
			await session.close();
		}
	});
});

/** A file store that refuses the whole-file writes of every transcript but `source` while `refuse` is set. */
class RefusingStore extends FileSessionStorage {
	refuse = true;
	constructor(readonly source: string) {
		super();
	}
	override async writeLinesAtomic(target: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		if (target !== this.source && this.refuse) {
			throw Object.assign(new Error("simulated store write refusal"), { code: "ENOSPC" });
		}
		return super.writeLinesAtomic(target, lines, options);
	}
	override writeLinesSync(target: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		if (target !== this.source && this.refuse) {
			throw Object.assign(new Error("simulated store write refusal"), { code: "ENOSPC" });
		}
		super.writeLinesSync(target, lines, options);
	}
}

/** `gate`, or a failure naming the id when `saving` gives one before it reaches the gate. */
function reached(gate: Promise<void>, saving: Promise<string | undefined>): Promise<void> {
	return Promise.race([
		gate,
		saving.then(id => {
			throw new Error(`gave spill ${id} before the scan reached its gate`);
		}),
	]);
}

/** Reads of `file` among the chunked reads a spy on a store's `readChunks` saw. */
function readsOf(reads: { mock: { calls: unknown[][] } }, file: string): number {
	return reads.mock.calls.filter(([read]) => read === file || read === path.resolve(file)).length;
}

/** Resolves when `session` asks to publish what it holds (`ensureOnDisk`), as a spill does before it reads ids. */
function publishRequested(session: SessionManager): { requested: Promise<void>; restore(): void } {
	const requested = Promise.withResolvers<void>();
	const ensureOnDisk = session.ensureOnDisk.bind(session);
	const spy = spyOn(session, "ensureOnDisk").mockImplementation(() => {
		requested.resolve();
		return ensureOnDisk();
	});
	return { requested: requested.promise, restore: () => spy.mockRestore() };
}

describe("spill ids of a session whose new transcript is not written yet", () => {
	it("publishes a move-off's sibling before it gives the sibling a spill", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file, sessionId } = await naming(tempDir.path(), "6");
		// Another writer holds the session, so a rewrite moves it off to a sibling; that sibling's write waits.
		class PausedSiblingStore extends FileSessionStorage {
			readonly entered = Promise.withResolvers<void>();
			readonly go = Promise.withResolvers<void>();
			override claimSession(
				id: string,
				sessionFile: string,
				options?: Parameters<FileSessionStorage["claimSession"]>[2],
			) {
				return id === sessionId ? null : super.claimSession(id, sessionFile, options);
			}
			override async writeLinesAtomic(target: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
				if (target !== file) {
					this.entered.resolve();
					await this.go.promise;
				}
				return super.writeLinesAtomic(target, lines, options);
			}
		}
		const store = new PausedSiblingStore();
		const manager = await SessionManager.open(file, tempDir.path(), store, { suppressBreadcrumb: true });
		const publish = manager.rewriteEntries();
		const publishing = publishRequested(manager);
		try {
			await store.entered.promise;
			const sibling = manager.getSessionFile()!;
			expect(sibling).not.toBe(file);
			const saving = manager.saveArtifact("new output");
			await reached(publishing.requested, saving);
			expect(await Bun.file(sibling).exists()).toBe(false);
			store.go.resolve();
			await publish;
			expect(await saving).toBe("7");
			expect(await manager.saveArtifact("later output")).toBe("8");
		} finally {
			publishing.restore();
			store.go.resolve();
			await publish;
			await manager.close();
		}
	});

	it.each([
		{ kind: "a forkFrom", make: (manager: SessionManager) => manager },
		{
			kind: "a persistent clone of a forkFrom",
			make: (manager: SessionManager) => manager.cloneCurrentSession({ persist: true }),
		},
	])("refuses a spill while $kind cannot publish its first write, and reads no source", async ({ make }) => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "6");
		const store = new RefusingStore(file);
		const manager = await SessionManager.forkFrom(file, tempDir.path(), tempDir.path(), store, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
		});
		const session = make(manager);
		const reads = spyOn(store, "readChunks");
		try {
			expect(await Bun.file(session.getSessionFile()!).exists()).toBe(false);
			expect(
				await session.saveArtifact("new output").then(
					id => `gave ${id}`,
					() => "refused",
				),
			).toBe("refused");
			store.refuse = false;
			expect(await session.saveArtifact("new output")).toBe("7");
			expect(readsOf(reads, file)).toBe(0);
		} finally {
			reads.mockRestore();
			store.refuse = false;
			if (session !== manager) await session.close();
			await manager.close();
		}
	});

	it("refuses a spill while a branch cannot publish its first write", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "6");
		const store = new RefusingStore(file);
		store.refuse = false;
		const session = await SessionManager.open(file, tempDir.path(), store, { suppressBreadcrumb: true });
		try {
			const leafId = session.appendMessage(assistant("done"));
			await session.flush();
			store.refuse = true;
			const branchFile = session.createBranchedSession(leafId);
			expect(branchFile).toBeDefined();
			expect(branchFile).not.toBe(file);
			expect(await Bun.file(branchFile!).exists()).toBe(false);
			expect(
				await session.saveArtifact("new output").then(
					id => `gave ${id}`,
					() => "refused",
				),
			).toBe("refused");
			store.refuse = false;
			expect(await session.saveArtifact("new output")).toBe("7");
		} finally {
			store.refuse = false;
			await session.close();
		}
	});
});

describe("spill ids of a session whose new transcript holds what it inherited", () => {
	it("reads only its own transcript once a fork's first write has landed", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "6");
		const store = new FileSessionStorage();
		const manager = await SessionManager.forkFrom(file, tempDir.path(), tempDir.path(), store, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
		});
		const reads = spyOn(store, "readChunks");
		try {
			const fork = manager.getSessionFile()!;
			expect(await Bun.file(fork).exists()).toBe(true);
			expect(await manager.saveArtifact("new output")).toBe("7");
			expect([readsOf(reads, fork), readsOf(reads, file)]).toEqual([1, 0]);
		} finally {
			reads.mockRestore();
			await manager.close();
		}
	});
});

describe("spill ids near the counter's limit", () => {
	// Spelled at run time, so a session that reads this file names no id near the limit.
	const last = SPILL_ID_LIMIT - 1;

	it("gives no id a later scan cannot read back, and no id twice", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), String(last - 1));
		const given: string[] = [];
		const giveThree = async (): Promise<void> => {
			const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				for (let n = 0; n < 3; n++) {
					const id = await session.saveArtifact(`output ${n}`).catch(() => undefined);
					if (id === undefined) continue;
					given.push(id);
					session.appendMessage(assistant(`Full output: local://${id}.log`));
				}
			} finally {
				await session.close();
			}
		};
		await giveThree();
		await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
		await giveThree();
		expect(given).toEqual([String(last), "0", "1", "2", "3", "4"]);
	});

	it("gives the free ids below the limit once a transcript names the last one, also after a reopen or a move", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), String(last));
		const open = () =>
			SessionManager.open(file, tempDir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
		const first = await open();
		try {
			const ids = [await first.saveArtifact("first"), await first.saveArtifact("second")];
			expect(ids).toEqual(["0", "1"]);
			first.appendMessage(assistant(`Full output: local://${ids[0]}.log and local://${ids[1]}.log`));
		} finally {
			await first.close();
		}
		const reopened = await open();
		try {
			expect(await reopened.saveArtifact("after reopen")).toBe("2");
		} finally {
			await reopened.close();
		}
		// A move that carries the transcript but not the directory: ids 0 and 1 are only named now.
		await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
		const moved = await open();
		try {
			expect(await moved.saveArtifact("after move")).toBe("2");
		} finally {
			await moved.close();
		}
	});

	it("searches the ids below the root's highest file once the ones above it are taken", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await namingWith(tempDir.path(), `local://${last}.log and local://0.log`);
		const root = path.join(file.slice(0, -".jsonl".length), "local");
		await fs.mkdir(root, { recursive: true });
		await Bun.write(path.join(root, `${last - 1}.log`), "an earlier spill");
		const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect([await session.saveArtifact("first"), await session.saveArtifact("second")]).toEqual(["1", "2"]);
		} finally {
			await session.close();
		}
	});

	it("reads no id from the limit on", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), String(SPILL_ID_LIMIT));
		const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect([await session.saveArtifact("first"), await session.saveArtifact("second")]).toEqual(["0", "1"]);
		} finally {
			await session.close();
		}
	});
});

describe("spill ids read across a rewrite of the transcript", () => {
	it("reads the transcript again when a rewrite races the read", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const sessionId = "01a1f000-0000-7000-8000-0000000000e1";
		const dir = db.dir.path();
		const file = path.join(dir, `2026-11-17T00-00-00-000Z_${sessionId}.jsonl`);
		const holder = await db.open({ claims: false });
		const transcript = (fill: string) => paddedTranscript(sessionId, "existing output: local://6.log", fill, 9);
		await holder.writeLinesAtomic(file, transcript("a"));
		await holder.drain(file);
		// A store opened before the write would not know the transcript is there.
		const reader = await db.open({ claims: false });
		const manager = await SessionManager.open(file, dir, reader, { suppressBreadcrumb: true });
		try {
			const race = raceAfterFirstChunk(reader, file, async () => {
				await holder.writeLinesAtomic(file, transcript("b"), { expectedSize: holder.statSync(file).size });
				await holder.drain(file);
			});
			expect(await manager.saveArtifact("first")).toBe("7");
			expect(race.ran).toBe(true);
		} finally {
			await manager.close();
		}
		// Nine 1 MiB parts written twice to SQLite: 3.6 to 5.2 s on a loaded devbox, past the 5 s default.
	}, 30_000);
});

describe("spill ids a link names among Markdown links", () => {
	it("reads a spill link that follows another link with no space between", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await namingWith(tempDir.path(), "[notes](local://notes.md),[spill](local://./0.log)");
		const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(await session.saveArtifact("new output")).toBe("1");
		} finally {
			await session.close();
		}
	});
});

describe("spill ids of a session that moves while a spill is allocated", () => {
	// A move takes the gc lock under the agent directory: keep it in the test's own directory.
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: TempDir;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-artifact-ids-agent-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		// A move can open the session index under the agent directory.
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		agentDir.removeSync();
	});

	it("waits for the move to place the transcript and the spill root together", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "0");
		class RenameGateStore extends FileSessionStorage {
			readonly renamed = Promise.withResolvers<void>();
			readonly resume = Promise.withResolvers<void>();
			override async rename(from: string, to: string): Promise<void> {
				await super.rename(from, to);
				if (path.resolve(from) !== path.resolve(file)) return;
				this.renamed.resolve();
				await this.resume.promise;
			}
		}
		const store = new RenameGateStore();
		const session = await SessionManager.open(file, tempDir.path(), store, { suppressBreadcrumb: true });
		const cwd = path.join(tempDir.path(), "moved-cwd");
		const sessions = path.join(tempDir.path(), "moved-sessions");
		await fs.mkdir(cwd, { recursive: true });
		const move = session.moveTo(cwd, sessions);
		try {
			await Promise.race([
				store.renamed.promise,
				move.then(() => {
					throw new Error("the move ended without renaming the transcript");
				}),
			]);
			const saving = session.saveArtifact("new output");
			store.resume.resolve();
			await move;
			expect(path.dirname(session.getSessionFile()!)).toBe(path.resolve(sessions));
			const id = await saving;
			expect({ id, path: await session.getArtifactPath(id!) }).toEqual({
				id: "1",
				path: path.join(session.getArtifactsDir()!, "local", "1.log"),
			});
		} finally {
			store.resume.resolve();
			await move.catch(() => undefined);
			await session.close();
		}
	});

	it("refuses a spill whose scan a move overtakes, and gives the next one an id past the moved transcript's", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "0");
		class ReadAndRenameGateStore extends FileSessionStorage {
			readonly atRead = Promise.withResolvers<void>();
			readonly releaseRead = Promise.withResolvers<void>();
			readonly renamed = Promise.withResolvers<void>();
			readonly resume = Promise.withResolvers<void>();
			holdRead = false;
			override readChunks(target: string, fromByte?: number): AsyncIterable<Uint8Array> {
				if (!this.holdRead || path.resolve(target) !== path.resolve(file))
					return super.readChunks(target, fromByte);
				this.holdRead = false;
				const read = (): AsyncIterable<Uint8Array> => super.readChunks(target, fromByte);
				const store = this;
				return (async function* () {
					store.atRead.resolve();
					await store.releaseRead.promise;
					yield* read();
				})();
			}
			override async rename(from: string, to: string): Promise<void> {
				await super.rename(from, to);
				if (path.resolve(from) !== path.resolve(file)) return;
				this.renamed.resolve();
				await this.resume.promise;
			}
		}
		const store = new ReadAndRenameGateStore();
		const session = await SessionManager.open(file, tempDir.path(), store, { suppressBreadcrumb: true });
		const cwd = path.join(tempDir.path(), "moved-cwd");
		const sessions = path.join(tempDir.path(), "moved-sessions");
		await fs.mkdir(cwd, { recursive: true });
		let move: Promise<void> | undefined;
		try {
			store.holdRead = true;
			const saving = session.saveArtifact("new output");
			await reached(store.atRead.promise, saving);
			move = session.moveTo(cwd, sessions);
			await Promise.race([
				store.renamed.promise,
				move.then(() => {
					throw new Error("the move ended without renaming the transcript");
				}),
			]);
			store.releaseRead.resolve();
			expect(
				await saving.then(
					id => `gave ${id}`,
					() => "refused",
				),
			).toBe("refused");
			store.resume.resolve();
			await move;
			expect(path.dirname(session.getSessionFile()!)).toBe(path.resolve(sessions));
			expect(await session.saveArtifact("next output")).toBe("1");
		} finally {
			store.releaseRead.resolve();
			store.resume.resolve();
			await move?.catch(() => undefined);
			await session.close();
		}
	});
});

/** Holds every whole-file write but the source transcript's until `released`: a fork's first publication. */
class HoldingStore extends FileSessionStorage {
	source: string | undefined;
	readonly released = Promise.withResolvers<void>();
	#nextHeld: PromiseWithResolvers<string> | undefined;
	/** The target of the next write held, once it is held. */
	nextHeldWrite(): Promise<string> {
		this.#nextHeld = Promise.withResolvers<string>();
		return this.#nextHeld.promise;
	}
	override async writeLinesAtomic(target: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		if (this.source && path.resolve(target) !== path.resolve(this.source)) {
			this.#nextHeld?.resolve(target);
			this.#nextHeld = undefined;
			await this.released.promise;
		}
		return super.writeLinesAtomic(target, lines, options);
	}
}

/** A session whose transcript links spill 0, forked in place with the fork's first write held. */
async function forkHeld(dir: string) {
	const store = new HoldingStore();
	const session = SessionManager.create(dir, dir, store);
	session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
	expect(await session.saveArtifact("output 0")).toBe("0");
	session.appendMessage(assistant("Full output: local://0.log"));
	await session.flush();
	const source = session.getSessionFile()!;
	store.source = source;
	const held = store.nextHeldWrite();
	const forked = session.fork();
	return { store, session, source, fork: await held, forked };
}

describe("spill ids of a fork published before its first spill", () => {
	// A move takes the gc lock under the agent directory: keep it in the test's own directory.
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: TempDir;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-artifact-ids-agent-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		// A move can open the session index under the agent directory.
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		agentDir.removeSync();
	});

	it.each([
		{ change: "nothing happens to the source", apply: async () => {} },
		{
			change: "the source moves away",
			apply: async (source: string) => {
				await fs.rename(source, `${source}.moved`);
			},
		},
		{
			change: "another manager moves the source with moveTo",
			apply: async (source: string, dir: string) => {
				const other = await SessionManager.open(source, dir, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				const cwd = path.join(dir, "moved-cwd");
				await fs.mkdir(cwd, { recursive: true });
				await other.moveTo(cwd, path.join(dir, "moved-sessions"));
				await other.close();
				expect(await Bun.file(source).exists()).toBe(false);
			},
		},
		{
			change: "another manager rewrites the source without the link",
			apply: async (source: string, dir: string) => {
				const other = await SessionManager.open(source, dir, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				const answer = other
					.getBranchView()
					.find(entry => entry.type === "message" && entry.message.role === "assistant");
				if (answer?.type !== "message" || answer.message.role !== "assistant") {
					throw new Error("Expected an assistant entry");
				}
				answer.message.content = [{ type: "text", text: "Full output: elided" }];
				await other.rewriteEntries();
				await other.close();
				expect(await Bun.file(source).text()).not.toContain("local://0.log");
			},
		},
	])("gives the fork's first spill no id its entries name when $change", async ({ apply }) => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { store, session, source, fork, forked } = await forkHeld(tempDir.path());
		const publishing = publishRequested(session);
		try {
			const saving = session.saveArtifact("new output");
			await reached(publishing.requested, saving);
			await apply(source, tempDir.path());
			store.released.resolve();
			await forked;
			const id = await saving;
			expect({ id, forkLinks0: (await Bun.file(fork).text()).includes("local://0.log") }).toEqual({
				id: "1",
				forkLinks0: true,
			});
			expect(await session.saveArtifact("second")).toBe("2");
		} finally {
			publishing.restore();
			store.released.resolve();
			await forked;
			await session.close();
		}
	});

	it("gives the first spill of a clone's fork, two forks deep, no id their entries name", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { store, session, source, fork, forked } = await forkHeld(tempDir.path());
		const clone = session.cloneCurrentSession({ persist: true });
		const secondHeld = store.nextHeldWrite();
		const secondFork = clone.fork();
		const publishing = publishRequested(clone);
		try {
			const newest = await secondHeld;
			expect([newest === fork, newest === source]).toEqual([false, false]);
			const saving = clone.saveArtifact("new output");
			await reached(publishing.requested, saving);
			await fs.rename(source, `${source}.moved`);
			store.released.resolve();
			await forked;
			await secondFork;
			const id = await saving;
			expect({ id, newestLinks0: (await Bun.file(newest).text()).includes("local://0.log") }).toEqual({
				id: "1",
				newestLinks0: true,
			});
		} finally {
			publishing.restore();
			store.released.resolve();
			await forked;
			await secondFork;
			await clone.close();
			await session.close();
		}
	});
});

describe("spill ids of a session not on disk yet", () => {
	it.each([
		{ case: "an early spill, then a draft saved and cleared", spill: true, user: false },
		{ case: "a user message, then a spill", spill: true, user: true },
		{ case: "a draft saved and cleared, and no spill", spill: false, user: false },
		{ case: "a user message, and no spill", spill: false, user: true },
	])("leaves no transcript after $case", async ({ spill, user }) => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		const file = session.getSessionFile()!;
		session.appendModelChange("anthropic/claude-test");
		session.appendThinkingLevelChange("high");
		if (user) session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		if (spill) expect(await session.saveArtifact("early output")).toBe("0");
		if (!user) {
			await session.saveDraft("a draft");
			await session.saveDraft("");
		}
		await session.close();
		expect(await Bun.file(file).exists()).toBe(false);
	});
});

describe("spill ids of a session that moves while its transcript is read", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: TempDir;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-artifact-ids-agent-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		agentDir.removeSync();
	});

	it("refuses an allocation a whole move overtakes, and gives the next one an id in the moved directory", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await namingWith(tempDir.path(), "outputs: local://0.log and local://6.log");
		class ReadGateStore extends FileSessionStorage {
			readonly atRead = Promise.withResolvers<void>();
			readonly releaseRead = Promise.withResolvers<void>();
			holdRead = false;
			override readChunks(target: string, fromByte?: number): AsyncIterable<Uint8Array> {
				if (!this.holdRead || path.resolve(target) !== path.resolve(file))
					return super.readChunks(target, fromByte);
				this.holdRead = false;
				const read = (): AsyncIterable<Uint8Array> => super.readChunks(target, fromByte);
				const store = this;
				return (async function* () {
					store.atRead.resolve();
					await store.releaseRead.promise;
					yield* read();
				})();
			}
		}
		const store = new ReadGateStore();
		const session = await SessionManager.open(file, tempDir.path(), store, { suppressBreadcrumb: true });
		const cwd = path.join(tempDir.path(), "moved-cwd");
		const sessions = path.join(tempDir.path(), "moved-sessions");
		await fs.mkdir(cwd, { recursive: true });
		try {
			store.holdRead = true;
			const allocating = session.allocateArtifactPath().then(({ id }) => id);
			await reached(store.atRead.promise, allocating);
			await session.moveTo(cwd, sessions);
			store.releaseRead.resolve();
			expect(
				await allocating.then(
					id => `gave ${id}`,
					(error: Error) => error.message,
				),
			).toContain("moved");
			const next = await session.allocateArtifactPath();
			expect(next).toEqual({ id: "7", path: path.join(session.getArtifactsDir()!, "local", "7.log") });
		} finally {
			store.releaseRead.resolve();
			await session.close();
		}
	});
});

describe("spill ids of a session that branches as a spill starts", () => {
	it.each([
		{ manager: "has read its ids", warm: true, ids: ["1", "2"] },
		{ manager: "has not read its ids yet", warm: false, ids: ["0", "1"] },
	])(
		"keeps a spill begun before a branch in the session it began in, whose manager $manager",
		async ({ warm, ids }) => {
			using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
			const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
			try {
				session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
				session.appendMessage(assistant("running it"));
				if (warm) expect(await session.saveArtifact("output 0")).toBe("0");
				const leafId = session.appendMessage(assistant("done"));
				await session.flush();
				const source = session.getSessionFile()!;
				const sourceRoot = path.join(source.slice(0, -".jsonl".length), "local");
				const saving = session.saveArtifact("before the branch");
				const allocating = session.allocateArtifactPath();
				const branch = session.createBranchedSession(leafId);
				expect(branch).not.toBe(source);
				// The two calls share the source's counter; which takes the lower id is theirs to settle.
				const saved = (await saving)!;
				const allocated = await allocating;
				expect([saved, allocated.id].sort()).toEqual([...ids]);
				expect(allocated.path).toBe(path.join(sourceRoot, `${allocated.id}.log`));
				expect(await Bun.file(path.join(sourceRoot, `${saved}.log`)).text()).toBe("before the branch");
			} finally {
				await session.close();
			}
		},
	);
});

describe("spill ids a session not on disk yet names", () => {
	it.each([
		{ names: "a spill its user message links", content: "Please read local://0.log", id: "1" },
		{ names: "no spill", content: "Please read the notes", id: "0" },
	])(
		"gives the first spill no id the session's own entries name when they name $names, and stays off disk",
		async ({ content, id }) => {
			using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
			const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
			const file = session.getSessionFile()!;
			try {
				session.appendMessage({ role: "user", content, timestamp: Date.now() });
				expect(await session.saveArtifact("first output")).toBe(id);
				expect(await Bun.file(file).exists()).toBe(false);
			} finally {
				await session.close();
			}
		},
	);
});

describe("spill ids of a fork restored from its own snapshot", () => {
	it("publishes a fork not written yet after restoreState(captureState()), before its first spill", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await naming(tempDir.path(), "6");
		const store = new RefusingStore(file);
		const manager = await SessionManager.forkFrom(file, tempDir.path(), tempDir.path(), store, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
		});
		try {
			const fork = manager.getSessionFile()!;
			expect(await Bun.file(fork).exists()).toBe(false);
			manager.restoreState(manager.captureState());
			store.refuse = false;
			expect(await manager.saveArtifact("new output")).toBe("7");
			expect(await Bun.file(fork).exists()).toBe(true);
		} finally {
			store.refuse = false;
			await manager.close();
		}
	});
});

describe("spill ids a session not on disk yet names while it publishes", () => {
	it("reads the rows it held when its first assistant turn lands while the journal read finds no journal", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		/** Holds the failure of the next read of `file` until `release`, after the read found the file missing. */
		class HeldMissStore extends FileSessionStorage {
			file: string | undefined;
			readonly missed = Promise.withResolvers<void>();
			readonly release = Promise.withResolvers<void>();
			override readChunks(target: string, fromByte?: number): AsyncIterable<Uint8Array> {
				if (!this.file || path.resolve(target) !== path.resolve(this.file))
					return super.readChunks(target, fromByte);
				this.file = undefined;
				const read = (): AsyncIterable<Uint8Array> => super.readChunks(target, fromByte);
				const store = this;
				return (async function* () {
					try {
						yield* read();
					} catch (error) {
						store.missed.resolve();
						await store.release.promise;
						throw error;
					}
				})();
			}
		}
		const store = new HeldMissStore();
		const session = SessionManager.create(tempDir.path(), tempDir.path(), store);
		const file = session.getSessionFile()!;
		try {
			session.appendMessage({ role: "user", content: "Please read local://0.log", timestamp: Date.now() });
			store.file = file;
			const saving = session.saveArtifact("first output");
			await reached(store.missed.promise, saving);
			session.appendMessage(assistant("reading it"));
			await session.flush();
			expect(await Bun.file(file).text()).toContain("local://0.log");
			store.release.resolve();
			expect(await saving).toBe("1");
		} finally {
			store.release.resolve();
			await session.close();
		}
	});
});

describe("spill ids of a journal opened where a moved session was", () => {
	// A move takes the gc lock under the agent directory: keep it in the test's own directory.
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: TempDir;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-artifact-ids-agent-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		// A move can open the session index under the agent directory.
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		agentDir.removeSync();
	});

	it.each([
		{
			journal: "another session's journal",
			id: "1",
			place: async (dir: string, oldFile: string) => {
				const other = await naming(path.join(dir, "other"), "0");
				await fs.rename(other.file, oldFile);
			},
		},
		{
			journal: "the same session, moved back by another process",
			id: "2",
			place: async (_dir: string, oldFile: string, movedFile: string) => {
				await fs.rename(movedFile, oldFile);
				await fs.rename(movedFile.slice(0, -".jsonl".length), oldFile.slice(0, -".jsonl".length));
			},
		},
	])("gives a spill an id once the manager opens $journal at the path it moved from", async ({ id, place }) => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		await fs.mkdir(path.join(tempDir.path(), "other"), { recursive: true });
		const { file } = await naming(tempDir.path(), "0");
		const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const cwd = path.join(tempDir.path(), "moved-cwd");
		await fs.mkdir(cwd, { recursive: true });
		try {
			expect(await session.saveArtifact("before the move")).toBe("1");
			await session.moveTo(cwd, path.join(tempDir.path(), "moved-sessions"));
			const movedFile = session.getSessionFile()!;
			expect(movedFile).not.toBe(file);
			await place(tempDir.path(), file, movedFile);
			await session.setSessionFile(file);
			expect(session.getSessionFile()).toBe(file);
			expect(await session.saveArtifact("after the reopen").catch((error: Error) => error.message)).toBe(id);
		} finally {
			await session.close();
		}
	});
});
