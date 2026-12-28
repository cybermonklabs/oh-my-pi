import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import {
	ensurePersistedRoster,
	lookOnceMore,
	settledRosterRevision,
	waitForPersistedRosterRefresh,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	MemorySessionStorage,
	onSessionWriterRelease,
	sessionJournalLiveness,
	sessionWriterClaimGeneration,
	setDefaultSessionStorage,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { MainSessionBridge, serveRegistry } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import type { AgentRegistryProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/agents-protocol";
import { RemoteAgentRegistry } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A transcript a roster scan accepts: header, persisted contract, one turn. */
async function writeTranscript(sessionDir: string, name: string, cwd: string): Promise<string> {
	fs.mkdirSync(sessionDir, { recursive: true });
	const manager = SessionManager.create(cwd, sessionDir, new FileSessionStorage());
	await manager.ensureOnDisk();
	manager.appendSessionInit({ systemPrompt: ["lane prompt"], task: "lane task", tools: ["read"] });
	manager.appendMessage({ role: "user", content: "earlier work", timestamp: Date.now() });
	const created = manager.getSessionFile();
	if (!created) throw new Error("Expected a persisted session file");
	await manager.close();
	const target = path.join(sessionDir, `${name}.jsonl`);
	fs.renameSync(created, target);
	return target;
}

/**
 * The shape of the 2026-12-21 tree: 3,485 subagent transcripts in 438
 * directories under the root's artifacts dir (437 parents with seven children
 * each, and six more). Each copy gets its own session id.
 */
async function buildLargeTree(tempDir: TempDir): Promise<{ rootFile: string; count: number }> {
	const dir = tempDir.path();
	const rootFile = await writeTranscript(dir, "root", dir);
	const artifacts = path.join(dir, "root");
	const template = await writeTranscript(path.join(dir, "template"), "T", dir);
	const text = fs.readFileSync(template, "utf8");
	const templateId = await readSessionHeaderId(template);
	if (!templateId) throw new Error("Expected a session id in the template");
	let count = 0;
	const copy = (file: string): void => {
		fs.writeFileSync(
			file,
			text.replaceAll(templateId, `${templateId.slice(0, -6)}${String(count).padStart(6, "0")}`),
		);
		count++;
	};
	fs.mkdirSync(artifacts, { recursive: true });
	for (let parent = 0; count < 3_485; parent++) {
		const name = `P${parent}`;
		copy(path.join(artifacts, `${name}.jsonl`));
		const children = path.join(artifacts, name);
		fs.mkdirSync(children);
		for (let child = 0; child < 7 && count < 3_485; child++) copy(path.join(children, `${name}.C${child}.jsonl`));
	}
	return { rootFile, count };
}

/**
 * A worker thread's proxy of `main`, its calls served in place by main's side
 * of the link; `calls` records each method the proxy calls.
 */
function workerProxyOf(main: AgentRegistry, calls: string[] = []): RemoteAgentRegistry {
	const serve = serveRegistry({} as never) as unknown as Record<
		string,
		(target: AgentRegistry, ...args: unknown[]) => unknown
	>;
	const invoke = (method: string, args: unknown[]): unknown => {
		calls.push(method);
		return serve[method](main, ...args);
	};
	const remote = {
		id: 1,
		call: async (method: string, ...args: unknown[]) => invoke(method, args),
		callSync: (method: string, ...args: unknown[]) => invoke(method, args),
		notify: (method: string, ...args: unknown[]) => {
			invoke(method, args);
		},
	} as unknown as RemoteObject<AgentRegistryProtocol>;
	return new RemoteAgentRegistry(remote);
}

/** Counts the listings of `dir`: one per roster scan that reaches it. */
function countListings(dir: string): { count(): number; restore(): void } {
	let listings = 0;
	const real = FileSessionStorage.prototype.listFilesSync;
	const list = spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
		this: FileSessionStorage,
		...args: Parameters<typeof real>
	) {
		if (args[0] === dir) listings++;
		return Reflect.apply(real, this, args);
	} as typeof real);
	return { count: () => listings, restore: () => list.mockRestore() };
}

function rosterIds(registry: AgentRegistryApi): string[] {
	return registry
		.list()
		.map(ref => ref.id)
		.sort();
}

describe("a subagent worker's roster", () => {
	let main: AgentRegistry;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		main = AgentRegistry.global() as AgentRegistry;
	});

	afterEach(async () => {
		await waitForPersistedRosterRefresh(main);
	});

	it("answers a worker's first start on a 3,485-transcript tree without a scan, with the main thread's roster", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-first-");
		const { rootFile, count } = await buildLargeTree(tempDir);
		expect(count).toBe(3_485);
		await ensurePersistedRoster(main, rootFile);
		const mainRoster = rosterIds(main);
		expect(mainRoster.length).toBe(3_485);
		using worker = workerProxyOf(main);
		const listings = countListings(rootFile.slice(0, -".jsonl".length));
		try {
			expect(await ensurePersistedRoster(worker, rootFile)).toBe(rootFile);
			expect(listings.count()).toBe(0);
			expect(rosterIds(worker)).toEqual(mainRoster);
		} finally {
			listings.restore();
		}
	}, 120_000);

	it("finds, from a worker, an agent that just ended in another thread, through the main thread's re-scan", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-lookup-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const siblingFile = await writeTranscript(path.join(dir, "root"), "Sibling", dir);
		const siblingId = await readSessionHeaderId(siblingFile);
		const lease = siblingId === undefined ? null : tryAcquireSessionLease(siblingId);
		if (!lease) throw new Error("Expected to take the sibling's lease");
		try {
			await ensurePersistedRoster(main, rootFile);
			expect(main.get("Sibling")).toBeUndefined();
		} finally {
			lease.release();
		}
		using worker = workerProxyOf(main);
		const found = await lookOnceMore(worker, () => worker.get("Sibling"), { sessionFile: rootFile });
		expect(found?.sessionFile).toBe(siblingFile);
	}, 30_000);

	it("resolves a worker's roster root in the worker transcripts' files, whatever main's default storage is", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-storage-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const siblingFile = await writeTranscript(path.join(dir, "root"), "Sibling", dir);
		const mainDefault = defaultSessionStorage();
		setDefaultSessionStorage(new MemorySessionStorage());
		try {
			using worker = workerProxyOf(main);
			expect(await ensurePersistedRoster(worker, siblingFile)).toBe(rootFile);
		} finally {
			setDefaultSessionStorage(mainDefault);
		}
	}, 30_000);

	it("leaves a file a live session holds off the roster a worker reads from the main thread, and still lists a transcript of a store that keeps keys as given at a held path", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-liveness-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(path.join(dir, "files"), "root", dir);
		const heldFile = await writeTranscript(path.join(dir, "files", "root"), "Held", dir);
		const freeFile = await writeTranscript(path.join(dir, "files", "root"), "Free", dir);
		const keyedRoot = await writeTranscript(path.join(dir, "keyed"), "root", dir);
		const keyedFile = await writeTranscript(path.join(dir, "keyed", "root"), "Keyed", dir);
		const keyed = new MemorySessionStorage();
		for (const file of [keyedRoot, keyedFile]) keyed.writeTextSync(file, fs.readFileSync(file, "utf8"));
		const leases = await Promise.all(
			[heldFile, keyedFile].map(async file => {
				const id = await readSessionHeaderId(file);
				const lease = id === undefined ? null : tryAcquireSessionLease(id);
				if (!lease) throw new Error(`Expected to take the lease of ${file}`);
				return lease;
			}),
		);
		const mainDefault = defaultSessionStorage();
		setDefaultSessionStorage(new MemorySessionStorage());
		try {
			using worker = workerProxyOf(main);
			const workerRoot = await ensurePersistedRoster(worker, rootFile);
			const keyedRootFound = await ensurePersistedRoster(main, keyedRoot, keyed);
			expect({
				workerRoot,
				keyedRootFound,
				held: worker.get("Held"),
				free: worker.get("Free")?.sessionFile,
				keyed: main.get("Keyed")?.sessionFile,
				liveness: [sessionJournalLiveness(heldFile), sessionJournalLiveness(keyedFile)],
			}).toEqual({
				workerRoot: rootFile,
				keyedRootFound: keyedRoot,
				held: undefined,
				free: freeFile,
				keyed: keyedFile,
				liveness: ["elsewhere", "elsewhere"],
			});
		} finally {
			setDefaultSessionStorage(mainDefault);
			for (const lease of leases) lease.release();
		}
	}, 30_000);

	it("finds a transcript a worker wrote after the main thread's last scan, once the worker reports its writer change", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-writer-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const template = await writeTranscript(path.join(dir, "template"), "T", dir);
		await ensurePersistedRoster(main, rootFile);
		// The worker's journal appears and its run ends there; its leases live in
		// the worker's own table, so this thread's writer generation never moves.
		const freshFile = path.join(dir, "root", "Fresh.jsonl");
		fs.mkdirSync(path.dirname(freshFile), { recursive: true });
		fs.copyFileSync(template, freshFile);
		const serve = serveRegistry({} as never) as unknown as Record<string, (target: AgentRegistry) => unknown>;
		serve.rosterWriterChanged(main);
		using worker = workerProxyOf(main);
		const found = await lookOnceMore(worker, () => worker.get("Fresh"), { sessionFile: rootFile });
		expect(found?.sessionFile).toBe(freshFile);
	}, 30_000);

	it("reuses a settled worker roster after foreign writer reports, but not caller-tree reports", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-scope-");
		const rootFile = await writeTranscript(tempDir.path(), "root", tempDir.path());
		using worker = workerProxyOf(main);
		expect(settledRosterRevision(worker, rootFile)).toBeUndefined();
		await ensurePersistedRoster(worker, rootFile);
		const revision = settledRosterRevision(worker, rootFile);
		expect(revision).toBeDefined();

		const serve = serveRegistry({} as never);
		const foreign = tempDir.join("foreign", "Peer.jsonl");
		serve.rosterWriterChanged(main, foreign);
		expect(settledRosterRevision(worker, rootFile)).toBe(revision);

		const local = tempDir.join("root", "Peer.jsonl");
		serve.rosterWriterChanged(main, foreign, local);
		expect(settledRosterRevision(worker, rootFile)).toBeUndefined();
	});

	it("keeps one verified file roster across main and worker lookups of the same root", async () => {
		using tempDir = TempDir.createSync("@omp-shared-file-roster-");
		const root = await writeTranscript(tempDir.join("a"), "main", tempDir.path());
		const rootDir = root.slice(0, -".jsonl".length);
		await writeTranscript(rootDir, "Old", tempDir.path());
		const foreign = await writeTranscript(tempDir.join("b", "main"), "Worker", tempDir.path());
		await Bun.write(tempDir.join("b", "main", "Worker.md"), "foreign output");
		main.register({ id: "Main", displayName: "main", kind: "main", session: null, sessionFile: root });
		main.register({
			id: "Worker",
			displayName: "foreign worker",
			kind: "sub",
			session: null,
			sessionFile: foreign,
			status: "idle",
		});

		const listings = countListings(rootDir);
		try {
			const router = InternalUrlRouter.instance();
			const context = { sessionFile: root, storage: defaultSessionStorage() };
			const generation = sessionWriterClaimGeneration();
			const url = "agent://Worker";
			expect((await router.resolve(url, context)).content).toBe("foreign output");
			const initial = { revision: settledRosterRevision(main, root), listings: listings.count() };
			expect(initial.revision).toBeDefined();
			expect(initial.listings).toBe(1);

			using worker = workerProxyOf(main);
			const workerStorage = new FileSessionStorage();
			const workerHit = await lookOnceMore(worker, () => settledRosterRevision(worker, root, workerStorage), {
				sessionFile: root,
				verifyDirectories: true,
			});
			const workerState = { revision: settledRosterRevision(main, root), listings: listings.count() };
			expect((await router.resolve(url, context)).content).toBe("foreign output");
			const mainState = { revision: settledRosterRevision(main, root), listings: listings.count() };

			expect(sessionWriterClaimGeneration()).toBe(generation);
			expect({ workerHit, workerState, mainState }).toEqual({
				workerHit: initial.revision,
				workerState: initial,
				mainState: initial,
			});
		} finally {
			listings.restore();
			InternalUrlRouter.resetForTests();
		}
	});

	it("does not share a verified roster with unrelated stores using the same root key", async () => {
		using tempDir = TempDir.createSync("@omp-roster-storage-identity-");
		const root = await writeTranscript(tempDir.path(), "main", tempDir.path());
		const rootDir = root.slice(0, -".jsonl".length);
		const workerFile = await writeTranscript(rootDir, "Worker", tempDir.path());
		class OtherStorage extends FileSessionStorage {}
		const original = new FileSessionStorage();
		await ensurePersistedRoster(main, root, original, true);
		expect(main.get("Worker")?.sessionFile).toBe(workerFile);

		const revision = settledRosterRevision(main, root);
		expect(revision).toBeDefined();
		expect(settledRosterRevision(main, root, original)).toBe(revision);
		expect(settledRosterRevision(main, root, new OtherStorage())).toBeUndefined();
		const isolated = new MemorySessionStorage();
		expect(settledRosterRevision(main, root, isolated)).toBeUndefined();
		isolated.writeTextSync(root, await original.readText(root));
		await ensurePersistedRoster(main, root, isolated, true);
		expect(settledRosterRevision(main, root)).not.toBe(revision);
	});

	it("reports each journal writer that stops on a worker to the main thread before the release returns", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-report-");
		const dir = tempDir.path();
		const file = await writeTranscript(dir, "Lane", dir);
		const calls: string[] = [];
		using _worker = workerProxyOf(main, calls);
		const manager = await SessionManager.open(file, dir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		expect(calls.filter(method => method === "rosterWriterChanged").length).toBe(0);
		await manager.close();
		expect(calls.filter(method => method === "rosterWriterChanged").length).toBe(1);
	}, 30_000);

	it("keeps a journal's lease whole when reporting its writer change fails", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-report-fails-");
		const dir = tempDir.path();
		const file = await writeTranscript(dir, "Lane", dir);
		const stop = onSessionWriterRelease(() => {
			throw new Error("link closed");
		});
		try {
			const manager = await SessionManager.open(file, dir, new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			manager.claimForWriting();
			expect(sessionJournalLiveness(file)).toBe("here");
			await manager.close();
			const id = await readSessionHeaderId(file);
			const lease = id === undefined ? null : tryAcquireSessionLease(id);
			expect(lease).not.toBeNull();
			lease?.release();
		} finally {
			stop();
		}
	}, 30_000);

	it("makes the main thread's roster old once a worker has exited, so a journal it never reported is found", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-exit-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		const template = await writeTranscript(path.join(dir, "template"), "T", dir);
		await ensurePersistedRoster(main, rootFile);
		// The worker took a new journal and died before it reported a release.
		const freshFile = path.join(dir, "root", "Fresh.jsonl");
		fs.mkdirSync(path.dirname(freshFile), { recursive: true });
		fs.copyFileSync(template, freshFile);
		const ended = Promise.withResolvers<void>();
		new MainSessionBridge({ threadId: "w9", ended: ended.promise } as never).exit("killed");
		ended.resolve();
		await ended.promise;
		const found = await lookOnceMore(main, () => main.get("Fresh"), { sessionFile: rootFile });
		expect(found?.sessionFile).toBe(freshFile);
	}, 30_000);

	it("reports a worker journal writer that moves to another file", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-move-");
		const dir = tempDir.path();
		const file = await writeTranscript(dir, "Lane", dir);
		const calls: string[] = [];
		using _worker = workerProxyOf(main, calls);
		const storage = new FileSessionStorage();
		const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true, throwIfMissing: true });
		manager.claimForWriting();
		const id = await readSessionHeaderId(file);
		if (id === undefined) throw new Error("Expected a session id");
		storage.retargetWriterClaim(id, path.join(dir, "Moved.jsonl"));
		expect(calls.filter(method => method === "rosterWriterChanged").length).toBe(1);
		await manager.close();
		expect(calls.filter(method => method === "rosterWriterChanged").length).toBe(2);
	}, 30_000);

	it("stops reporting writer changes once a worker's registry proxy is disposed", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-dispose-");
		const dir = tempDir.path();
		const file = await writeTranscript(dir, "Lane", dir);
		const calls: string[] = [];
		workerProxyOf(main, calls)[Symbol.dispose]();
		const manager = await SessionManager.open(file, dir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.claimForWriting();
		await manager.close();
		expect(calls.filter(method => method === "rosterWriterChanged").length).toBe(0);
	}, 30_000);
});
