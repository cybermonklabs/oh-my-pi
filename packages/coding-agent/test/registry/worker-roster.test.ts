import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import {
	ensurePersistedRoster,
	lookOnceMore,
	RosterLoadingError,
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
import type { WorkerThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import {
	type RemoteObject,
	type RpcApi,
	type RpcEndpoint,
	type RpcFrame,
	RpcLink,
	type RpcMethod,
} from "@oh-my-pi/pi-coding-agent/thread/rpc";
import {
	agentsThreadService,
	MainSessionBridge,
	serveRegistry,
} from "@oh-my-pi/pi-coding-agent/thread/services/agents";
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
 * of the link; `calls` records each method the proxy calls. `hold` keeps an
 * asynchronous call from reaching main until the promise it returns settles.
 */
function workerProxyOf(
	main: AgentRegistry,
	calls: string[] = [],
	hold?: (method: string) => Promise<void> | undefined,
): RemoteAgentRegistry {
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
		call: async (method: string, ...args: unknown[]) => {
			await hold?.(method);
			return invoke(method, args);
		},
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

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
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

	it("ends a worker's bounded roster call at its deadline while the main thread's call for it waits", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-bound-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		// Main finds the root of the worker's tree first; hold that.
		const gate = Promise.withResolvers<void>();
		const real = FileSessionStorage.prototype.exists;
		const exists = spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async function (
			this: FileSessionStorage,
			file: string,
		) {
			await gate.promise;
			return Reflect.apply(real, this, [file]);
		});
		try {
			using worker = workerProxyOf(main);
			const call = ensurePersistedRoster(worker, rootFile, undefined, false, { deadline: performance.now() + 100 });
			// The bound is real time: a hung call is told from a bounded one by the clock.
			const outcome = await Promise.race([
				call.then(
					() => "answered",
					(error: unknown) => error,
				),
				Bun.sleep(3_000).then(() => "pending"),
			]);
			expect(outcome).toBeInstanceOf(RosterLoadingError);
		} finally {
			exists.mockRestore();
			gate.resolve();
		}
	}, 30_000);

	it("brings a roster wait that passed its bound across a worker link as RosterLoadingError", async () => {
		type ProbeApi = { probe: RpcMethod<[], void> };
		const pair = new MessageChannel();
		const mainLink = new RpcLink<ProbeApi, RpcApi>(portEndpoint(pair.port1), { name: "main" });
		const workerLink = new RpcLink<RpcApi, ProbeApi>(portEndpoint(pair.port2), { name: "worker" });
		try {
			// The agents service registers the errors a worker's roster calls get back from main.
			agentsThreadService.installWorker?.(workerLink as unknown as WorkerThreadLink);
			mainLink.handle("probe", () => {
				throw new RosterLoadingError(undefined, "/sessions/root.jsonl");
			});
			const error = await workerLink.call("probe").then(
				() => undefined,
				(failure: unknown) => failure,
			);
			expect(error).toBeInstanceOf(RosterLoadingError);
			expect((error as RosterLoadingError).rootSessionFile).toBe("/sessions/root.jsonl");
		} finally {
			mainLink.close();
			workerLink.close();
			pair.port1.close();
		}
	});

	it("ends a worker's look at its call's deadline when main's answer does not come", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-reply-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		await ensurePersistedRoster(main, rootFile);
		// Main has not answered the worker's wait, or its answer is still on the link.
		const gate = Promise.withResolvers<void>();
		using worker = workerProxyOf(main, [], method => (method === "rosterLookupWait" ? gate.promise : undefined));
		try {
			const look = lookOnceMore(worker, () => undefined, {
				sessionFile: rootFile,
				bound: { deadline: performance.now() + 100 },
			});
			// The bound is real time: a hung look is told from a bounded one by the clock.
			const outcome = await Promise.race([
				look.then(
					() => "answered",
					(error: unknown) => error,
				),
				Bun.sleep(3_000).then(() => "pending"),
			]);
			expect(outcome).toBeInstanceOf(RosterLoadingError);
		} finally {
			gate.resolve();
		}
	}, 30_000);

	it("asks main nothing for a worker's look whose call's deadline passed, and leaves no late failure unhandled", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-expired-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		await ensurePersistedRoster(main, rootFile);
		// Main's answer to a wait, were one asked for, fails once the gate opens.
		const gate = Promise.withResolvers<void>();
		let asked = 0;
		using worker = workerProxyOf(main, [], method => {
			if (method !== "rosterLookupWait") return undefined;
			asked++;
			return gate.promise.then(() => {
				throw new Error("main's late failure");
			});
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			// The call's other waits spent its deadline before this look.
			const outcome = await lookOnceMore(worker, () => undefined, {
				sessionFile: rootFile,
				bound: { deadline: performance.now() - 1 },
			}).then(
				() => "answered",
				(error: unknown) => error,
			);
			expect(outcome).toBeInstanceOf(RosterLoadingError);
			expect(asked).toBe(0);
			gate.resolve();
			// A rejection nobody handles is reported a turn after it settles.
			await Bun.sleep(50);
			expect(unhandled).toEqual([]);
		} finally {
			gate.resolve();
			process.off("unhandledRejection", onUnhandled);
		}
	}, 30_000);

	it("leaves no late failure of main's roster call unhandled when the worker's call's deadline had passed", async () => {
		using tempDir = TempDir.createSync("@omp-worker-roster-late-ensure-");
		const dir = tempDir.path();
		const rootFile = await writeTranscript(dir, "root", dir);
		// Main's answer to the worker's roster call fails once the gate opens.
		const gate = Promise.withResolvers<void>();
		using worker = workerProxyOf(main, [], method =>
			method === "rosterEnsure"
				? gate.promise.then(() => {
						throw new Error("main's late failure");
					})
				: undefined,
		);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			// The call's other waits spent its deadline before this roster call.
			const outcome = await ensurePersistedRoster(worker, rootFile, undefined, false, {
				deadline: performance.now() - 1,
			}).then(
				() => "answered",
				(error: unknown) => error,
			);
			expect(outcome).toBeInstanceOf(RosterLoadingError);
			gate.resolve();
			// A rejection nobody handles is reported a turn after it settles.
			await Bun.sleep(50);
			expect(unhandled).toEqual([]);
		} finally {
			gate.resolve();
			process.off("unhandledRejection", onUnhandled);
		}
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
