import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { ResultIdentity } from "@oh-my-pi/pi-coding-agent/async/result-custody";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { SecurityCoordinator } from "@oh-my-pi/pi-coding-agent/security/coordinator";
import { SecurityStore } from "@oh-my-pi/pi-coding-agent/security/store";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ASYNC_INLINE_RESULT_MAX_CHARS } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { warmUpSubagentWorker } from "@oh-my-pi/pi-coding-agent/thread/worker-warm-up";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { currentResult } from "./helpers/async-result-owner";
import { localSession } from "./helpers/local-session";
import {
	diskResultCount,
	journalPath,
	resultCount,
	type ResultSessionFixture,
	resultSessionFixture,
	resultSessionModel,
	seedJournal,
} from "./helpers/result-receipt-session";
import { assistantMsg, userMsg } from "./utilities";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const PARENT = "ReceiptParent";
const WORKER = "ReceiptChild";
const WORKER_RESULT = "CHILD_RESULT_IN_FLIGHT_WHEN_PARKED";
const IDLE_TTL_MS = 50;
/** Longer than the job manager's first delivery retry (500 ms plus up to 200 ms of jitter). */
const RETRY_WINDOW_MS = 1_000;
const DURABLE_RESULT = "CHILD_RESULT_AFTER_DURABLE_LIFECYCLE_CHANGE";
const OTHER_RESULT = "RESULT_FROM_THE_OTHER_ROOT";

interface ParkTree extends AsyncDisposable {
	registry: AgentRegistry;
	lifecycle: AgentLifecycleManager;
	jobs: AsyncJobManager;
	parent: AgentSession;
	child: AgentSession;
	ref: AgentRef;
	parentFile: string;
	childFile: string;
	revive(ref: AgentRef): Promise<AgentSession>;
	complete(text: string): Promise<void>;
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function journalFile(store: SessionManager): string {
	const file = store.getSessionFile();
	if (!file) throw new Error("The fixture needs a persistent journal");
	return file;
}

/** Async-result rows on disk that carry `text`. */
function journalResultCount(file: string, text: string): number {
	if (!fs.existsSync(file)) return 0;
	let count = 0;
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let entry: { type?: unknown; customType?: unknown; content?: unknown };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type !== "custom_message" || entry.customType !== "async-result") continue;
		if (JSON.stringify(entry.content).includes(text)) count++;
	}
	return count;
}

async function pump(session: AgentSession, jobs: AsyncJobManager): Promise<void> {
	await session.yieldQueue.flush("idle");
	await jobs.drainDeliveries({ timeoutMs: 500 });
	await session.waitForIdle();
	await session.sessionManager.flush();
}

async function parkTree(): Promise<ParkTree> {
	const temp = TempDir.createSync("@result-receipt-park-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = () =>
		Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "off",
			"autolearn.enabled": false,
			"todo.enabled": false,
		});
	const modelRegistry = new ModelRegistry(auth, undefined, { settings: settings() });
	const jobs = new AsyncJobManager({});
	const registry = new AgentRegistry();
	const lifecycle = new AgentLifecycleManager(registry);
	const sessions: AgentSession[] = [];

	async function open(
		store: SessionManager,
		id: string,
		options: Pick<
			sdk.CreateAgentSessionOptions,
			"expectedAgentRef" | "parentAgentId" | "parentTaskPrefix" | "taskDepth"
		>,
	): Promise<AgentSession> {
		const mock = createMockModel({
			id: MODEL.id,
			provider: MODEL.provider,
			handler: { content: ["Result received."] },
		});
		const { session } = await sdk.createAgentSession({
			cwd: temp.path(),
			agentDir: temp.join("agent"),
			authStorage: auth,
			settings: settings(),
			model: MODEL,
			modelRegistry,
			getApiKey: () => "test-key",
			sessionManager: store,
			agentRegistry: registry,
			agentId: id,
			asyncJobManager: jobs,
			bindProcessState: false,
			enableIrc: false,
			enableMCP: false,
			enableLsp: false,
			disableExtensionDiscovery: true,
			cacheWarming: "off",
			skipPythonPreflight: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			...options,
		});
		session.agent.streamFn = mock.stream;
		session.subscribe(() => {});
		sessions.push(session);
		return session;
	}

	const parentStore = SessionManager.create(temp.path(), temp.join("parent"));
	const parent = await open(parentStore, PARENT, {});
	const childStore = SessionManager.create(temp.path(), temp.join("child"));
	childStore.appendMessage(userMsg("An established conversation"));
	childStore.appendMessage({ ...assistantMsg("Established reply"), model: MODEL.id });
	await childStore.ensureOnDisk();
	const childFile = journalFile(childStore);
	const childOptions = { parentAgentId: PARENT, parentTaskPrefix: WORKER, taskDepth: 1 };
	const child = await open(childStore, WORKER, { ...childOptions, expectedAgentRef: null });
	const ref = registry.get(WORKER);
	if (!ref) throw new Error("Expected the child to be registered");

	const tree: ParkTree = {
		registry,
		lifecycle,
		jobs,
		parent,
		child,
		ref,
		parentFile: journalFile(parentStore),
		childFile,
		async revive(expected) {
			const store = await SessionManager.open(childFile, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				return await open(store, WORKER, { ...childOptions, expectedAgentRef: expected });
			} catch (error) {
				await store.close();
				throw error;
			}
		},
		async complete(text) {
			const jobId = jobs.register("task", text.slice(0, 40), async () => text, { ownerId: WORKER });
			await jobs.getJob(jobId)?.promise;
		},
		async [Symbol.asyncDispose]() {
			for (const session of sessions.toReversed()) await session.dispose();
			await lifecycle.dispose();
			await jobs.dispose({ timeoutMs: 500 });
			auth.close();
			temp.removeSync();
		},
	};
	cleanups.push(async () => {
		await tree[Symbol.asyncDispose]();
	});
	return tree;
}

async function until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(5);
	}
	return true;
}

describe("a parked agent keeps the result that was on its way to it", () => {
	it.each([
		{ name: "inline", text: WORKER_RESULT },
		{ name: "spilled", text: `${WORKER_RESULT}\n${"x".repeat(ASYNC_INLINE_RESULT_MAX_CHARS + 1_000)}` },
	])(
		"control: without a park the $name result lands once in the agent's own journal",
		async ({ text }) => {
			const tree = await parkTree();
			await tree.complete(text);
			await pump(tree.child, tree.jobs);
			expect(journalResultCount(tree.childFile, WORKER_RESULT)).toBe(1);
			expect(journalResultCount(tree.parentFile, WORKER_RESULT)).toBe(0);
		},
		15_000,
	);

	it("P1: the idle timer parks the agent while its result waits on the queue", async () => {
		const tree = await parkTree();
		// The result reached the child's queue, and the idle flush that would inject it has not run yet.
		const held = spyOn(tree.child.yieldQueue, "flush").mockResolvedValue(undefined);
		try {
			await tree.complete(WORKER_RESULT);
			expect(await until(() => tree.child.yieldQueue.has("async-result"), 2_000)).toBe(true);
			// The run ended: the executor marks the agent idle and the lifecycle adopts it, which arms the idle timer.
			tree.registry.setStatus(WORKER, "idle", tree.ref);
			tree.lifecycle.adopt(WORKER, { idleTtlMs: IDLE_TTL_MS, revive: ref => tree.revive(ref) }, tree.ref);
			await Bun.sleep(IDLE_TTL_MS * 5);
			expect(tree.registry.get(WORKER)?.status).toBe("parked");
		} finally {
			held.mockRestore();
		}
		// The agent revives later, when something next addresses it.
		await Bun.sleep(RETRY_WINDOW_MS);
		const live = localSession(await tree.lifecycle.ensureLive(WORKER));
		await pump(live, tree.jobs);
		expect(journalResultCount(tree.childFile, WORKER_RESULT)).toBe(1);
		expect(journalResultCount(tree.parentFile, WORKER_RESULT)).toBe(0);
	}, 15_000);

	it("P2: the agent parks while its result is being formatted for delivery", async () => {
		const tree = await parkTree();
		tree.lifecycle.adopt(WORKER, { idleTtlMs: 0, revive: ref => tree.revive(ref) }, tree.ref);
		const longResult = `${WORKER_RESULT}\n${"x".repeat(ASYNC_INLINE_RESULT_MAX_CHARS + 1_000)}`;
		const store = tree.child.sessionManager;
		const allocate = store.allocateArtifactPath.bind(store);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spill = spyOn(store, "allocateArtifactPath").mockImplementation(async () => {
			reached.resolve();
			await release.promise;
			return allocate();
		});
		try {
			const completed = tree.complete(longResult);
			const formatting = await Promise.race([reached.promise.then(() => true), Bun.sleep(2_000).then(() => false)]);
			expect(formatting).toBe(true);
			await tree.lifecycle.park(WORKER);
			expect(tree.registry.get(WORKER)?.status).toBe("parked");
			release.resolve();
			await completed;
		} finally {
			release.resolve();
			spill.mockRestore();
		}
		await Bun.sleep(RETRY_WINDOW_MS);
		const live = localSession(await tree.lifecycle.ensureLive(WORKER));
		await pump(live, tree.jobs);
		expect(journalResultCount(tree.childFile, WORKER_RESULT)).toBe(1);
		expect(journalResultCount(tree.parentFile, WORKER_RESULT)).toBe(0);
	}, 15_000);
});

async function openSdk(
	f: ResultSessionFixture,
	registry: AgentRegistry,
	store: SessionManager,
	id: string,
	options: Pick<
		sdk.CreateAgentSessionOptions,
		"expectedAgentRef" | "asyncJobManager" | "parentAgentId" | "parentTaskPrefix" | "taskDepth"
	> = {},
) {
	const mock = createMockModel({
		id: resultSessionModel.id,
		provider: resultSessionModel.provider,
		handler: { content: ["Result received."] },
	});
	const { session } = await sdk.createAgentSession({
		cwd: f.temp.path(),
		agentDir: f.temp.join("agent"),
		authStorage: f.auth,
		settings: f.settings(),
		model: resultSessionModel,
		modelRegistry: f.registry,
		getApiKey: () => "test-key",
		sessionManager: store,
		agentRegistry: registry,
		agentId: id,
		bindProcessState: false,
		enableIrc: false,
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		cacheWarming: "off",
		skipPythonPreflight: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		...options,
	});
	session.agent.streamFn = mock.stream;
	session.subscribe(() => {});
	return session;
}

function managerOf(session: AgentSession): AsyncJobManagerApi {
	const manager = session.asyncJobManager;
	if (!manager) throw new Error("The SDK session must have a background job manager");
	return manager;
}

async function completeOnQueue(session: AgentSession, id: string, text: string) {
	const manager = managerOf(session);
	const parked = spyOn(session.yieldQueue, "flush").mockResolvedValue(undefined);
	const jobId = manager.register("task", text, async () => text, { id: text, ownerId: id });
	try {
		const job = currentResult(manager, jobId);
		await job.promise;
		// Custody offers the settled result from a microtask; the session's sink queues it a few turns later.
		expect(await until(() => session.yieldQueue.has("async-result"), 1_000)).toBe(true);
		expect(resultCount(session.sessionManager, text)).toBe(0);
		return {
			identity: { resultId: job.resultId, jobIncarnation: job.jobIncarnation },
			release: () => parked.mockRestore(),
		};
	} catch (error) {
		parked.mockRestore();
		throw error;
	}
}

async function pumpSdk(session: AgentSession) {
	await session.yieldQueue.flush("idle");
	await managerOf(session).drainDeliveries({ timeoutMs: 500 });
	await session.waitForIdle();
	await session.sessionManager.flush();
}

async function reopen(file: string): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), undefined, { suppressBreadcrumb: true, throwIfMissing: true });
}

async function parkedFixture(
	f: ResultSessionFixture,
	afterReviverConstructed?: (session: AgentSession) => Promise<void>,
) {
	const registry = new AgentRegistry();
	const lifecycle = new AgentLifecycleManager(registry);
	const parent = await openSdk(f, registry, f.persistent(), PARENT);
	const originalStore = f.persistent();
	await seedJournal(originalStore);
	const file = journalPath(originalStore);
	const originalJournal = originalStore.getJournal();
	const children: AgentSession[] = [];
	async function start(store: SessionManager, expectedAgentRef: AgentRef | null | undefined) {
		const session = await openSdk(f, registry, store, WORKER, {
			parentAgentId: PARENT,
			parentTaskPrefix: WORKER,
			taskDepth: 1,
			asyncJobManager: managerOf(parent),
			expectedAgentRef,
		});
		children.push(session);
		return session;
	}
	async function revive(ref: AgentRef) {
		if (!ref.sessionFile) throw new Error("The parked registration did not retain its journal path");
		const store = await SessionManager.open(ref.sessionFile, undefined, undefined, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			const revived = await start(store, ref);
			await afterReviverConstructed?.(revived);
			return revived;
		} catch (error) {
			await store.close();
			throw error;
		}
	}
	const child = await start(originalStore, null);
	const ref = registry.get(WORKER);
	if (!ref) throw new Error("Expected a registered child before parking");
	lifecycle.adopt(WORKER, { idleTtlMs: 0, revive: () => revive(ref) }, ref);
	return {
		parent,
		child,
		registry,
		lifecycle,
		ref,
		revive,
		start,
		file,
		originalJournal,
		live: () => children.findLast(session => session === registry.get(WORKER)?.session),
		async [Symbol.asyncDispose]() {
			for (const session of children.toReversed()) await session.dispose();
			await lifecycle.dispose();
			await parent.dispose();
		},
	};
}

describe("registry lifecycle and conversation custody", () => {
	for (const mode of ["normal park", "failed attachment before retry"] as const) {
		it(`${mode} restores the result once in the verified worker journal`, async () => {
			await using f = await resultSessionFixture();
			await using tree = await parkedFixture(f);
			const queued = await completeOnQueue(tree.child, WORKER, DURABLE_RESULT);
			try {
				await tree.lifecycle.park(WORKER);
				expect(tree.registry.get(WORKER)?.status).toBe("parked");
				queued.release();
				expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(0);
				if (mode === "failed attachment before retry") {
					const failAttach = spyOn(tree.registry, "attachSession").mockReturnValueOnce(false);
					try {
						await expect(tree.lifecycle.ensureLive(WORKER)).rejects.toThrow(
							/replaced during session initialization/i,
						);
					} finally {
						failAttach.mockRestore();
					}
					expect(tree.registry.get(WORKER)?.session).toBeNull();
					expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(0);
				}
				await tree.lifecycle.ensureLive(WORKER);
				const live = tree.live();
				if (!live) throw new Error("Revival did not create an SDK session");
				expect(live.sessionManager.getJournal()).not.toBe(tree.originalJournal);
				await pumpSdk(live);
				expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(1);
			} finally {
				queued.release();
			}
		});
	}

	it("keeps custody until the lifecycle accepts the exact revived session", async () => {
		await using f = await resultSessionFixture();
		const constructed = Promise.withResolvers<AgentSession>();
		const allowAttachment = Promise.withResolvers<void>();
		await using tree = await parkedFixture(f, async session => {
			constructed.resolve(session);
			await allowAttachment.promise;
		});
		const queued = await completeOnQueue(tree.child, WORKER, DURABLE_RESULT);
		try {
			await tree.lifecycle.park(WORKER);
			expect(tree.registry.get(WORKER)?.status).toBe("parked");
		} finally {
			queued.release();
		}
		const pending = tree.lifecycle.ensureLive(WORKER);
		let provisional: AgentSession | undefined;
		try {
			provisional = await Promise.race([
				constructed.promise,
				pending.then(() => {
					throw new Error("The reviver completed before the test released it");
				}),
			]);
			expect(tree.registry.get(WORKER)?.status).toBe("running");
			await pumpSdk(provisional);
			expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(0);
		} finally {
			allowAttachment.resolve();
			await pending;
		}
		expect(tree.registry.get(WORKER)?.status).toBe("idle");
		await pumpSdk(provisional);
		expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(1);
	});

	it("parks and revives an earlier branch that does not contain the original launch", async () => {
		await using f = await resultSessionFixture();
		await using tree = await parkedFixture(f);
		const store = tree.child.sessionManager;
		const selected = store.getLeafId();
		if (!selected) throw new Error("The seeded worker has no branch to retain");
		const launch = store.appendMessage(userMsg("Later launch excluded by the fork"));
		await store.flush();
		const queued = await completeOnQueue(tree.child, WORKER, DURABLE_RESULT);
		try {
			expect(await tree.child.fork(selected)).toBe(true);
			const fork = journalPath(store);
			expect(fork).not.toBe(tree.file);
			await tree.lifecycle.park(WORKER);
			queued.release();
			expect(tree.registry.get(WORKER)?.sessionFile).toBe(fork);
			await tree.lifecycle.ensureLive(WORKER);
			const revived = tree.live();
			if (!revived) throw new Error("Revival did not attach the selected branch");
			expect(revived.sessionManager.getJournal()).not.toBe(tree.originalJournal);
			expect(revived.sessionManager.getBranch().some(entry => entry.id === selected)).toBe(true);
			expect(revived.sessionManager.getEntry(launch)).toBeUndefined();
			await pumpSdk(revived);
			expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(0);
			expect(await diskResultCount(fork, f.temp.path(), DURABLE_RESULT)).toBe(1);
		} finally {
			queued.release();
		}
	});

	it("holds a parked result when that agent never revives", async () => {
		await using f = await resultSessionFixture();
		await using tree = await parkedFixture(f);
		const queued = await completeOnQueue(tree.child, WORKER, DURABLE_RESULT);
		try {
			await tree.lifecycle.park(WORKER);
			queued.release();
			await pumpSdk(tree.parent);
			expect(resultCount(tree.parent.sessionManager, DURABLE_RESULT)).toBe(0);
			expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(0);
			expect(managerOf(tree.parent).getResultCustodyState(queued.identity)).toEqual({ kind: "held" });
		} finally {
			queued.release();
		}
	});

	it("retires a replaced generation without sending a late offer into either wrong transcript", async () => {
		await using f = await resultSessionFixture();
		await using tree = await parkedFixture(f);
		const queued = await completeOnQueue(tree.child, WORKER, DURABLE_RESULT);
		const [late] = tree.child.yieldQueue.drainLazy();
		if (!late) throw new Error("The original generation did not receive an offer");
		try {
			const replacementStore = f.persistent();
			await seedJournal(replacementStore);
			const replacement = await tree.start(replacementStore, undefined);
			expect(tree.registry.get(WORKER)).not.toBe(tree.ref);
			expect(late()).toBeNull();
			queued.release();
			await pumpSdk(replacement);
			expect(resultCount(replacementStore, DURABLE_RESULT)).toBe(0);
			expect(await diskResultCount(tree.file, f.temp.path(), DURABLE_RESULT)).toBe(0);
		} finally {
			queued.release();
		}
	});

	it("two roots using the same name keep each root's result in its own transcript", async () => {
		await using f = await resultSessionFixture();
		const first = await openSdk(f, new AgentRegistry(), f.persistent(), PARENT);
		const second = await openSdk(f, new AgentRegistry(), f.persistent(), PARENT);
		try {
			await seedJournal(first.sessionManager);
			await seedJournal(second.sessionManager);
			const held = await completeOnQueue(first, PARENT, DURABLE_RESULT);
			try {
				await first.dispose();
				held.release();
				const secondJobs = managerOf(second);
				const id = secondJobs.register("task", OTHER_RESULT, async () => OTHER_RESULT, { ownerId: PARENT });
				await secondJobs.getJob(id)?.promise;
				await pumpSdk(second);
				expect(resultCount(second.sessionManager, DURABLE_RESULT)).toBe(0);
				expect(resultCount(second.sessionManager, OTHER_RESULT)).toBe(1);
				expect(managerOf(first).getResultCustodyState(held.identity)).toEqual({ kind: "held" });
			} finally {
				held.release();
			}
		} finally {
			await Promise.all([first.dispose(), second.dispose()]);
		}
	});

	it("concurrent root shutdown leaves both results available for independent reopen", async () => {
		await using f = await resultSessionFixture();
		const first = await openSdk(f, new AgentRegistry(), f.persistent(), PARENT);
		const second = await openSdk(f, new AgentRegistry(), f.persistent(), WORKER);
		try {
			await seedJournal(first.sessionManager);
			await seedJournal(second.sessionManager);
			const firstPath = journalPath(first.sessionManager);
			const secondPath = journalPath(second.sessionManager);
			const a = await completeOnQueue(first, PARENT, DURABLE_RESULT);
			const b = await completeOnQueue(second, WORKER, OTHER_RESULT);
			try {
				await Promise.all([first.dispose(), first.dispose(), second.dispose()]);
			} finally {
				a.release();
				b.release();
			}
			const reopenedFirst = await openSdk(f, new AgentRegistry(), await reopen(firstPath), PARENT);
			const reopenedSecond = await openSdk(f, new AgentRegistry(), await reopen(secondPath), WORKER);
			try {
				await Promise.all([pumpSdk(reopenedFirst), pumpSdk(reopenedSecond)]);
				expect(resultCount(reopenedFirst.sessionManager, OTHER_RESULT)).toBe(0);
				expect(resultCount(reopenedSecond.sessionManager, DURABLE_RESULT)).toBe(0);
				expect(resultCount(reopenedFirst.sessionManager, DURABLE_RESULT)).toBe(1);
				expect(resultCount(reopenedSecond.sessionManager, OTHER_RESULT)).toBe(1);
			} finally {
				await Promise.all([reopenedFirst.dispose(), reopenedSecond.dispose()]);
			}
		} finally {
			await Promise.all([first.dispose(), second.dispose()]);
		}
	});
});

describe("isolated and shared SDK lifecycle", () => {
	it("holds a completed security review result when the coordinator closes while its host stays live", async () => {
		await using f = await resultSessionFixture();
		const repository = f.temp.join("scan-repo");
		const workingFile = path.join(repository, "src", "app.ts");
		await fsp.mkdir(path.dirname(workingFile), { recursive: true });
		await Bun.write(workingFile, "export const sample = true;\n");
		await f.auth.credentials.set("openai-codex", {
			type: "oauth",
			access: "security-fixture-access",
			refresh: "security-fixture-refresh",
			expires: Date.now() + 60 * 60_000,
			accountId: "security-fixture",
			email: "security@example.invalid",
			orgId: "security-fixture",
			orgName: "pro",
		});
		const account = f.auth.oauth.accounts("openai-codex")[0];
		if (!account) throw new Error("Missing the fixture OpenAI account");
		const mock = createMockModel({
			id: "security-receipt",
			provider: "openai-codex",
			handler: { content: ["The review stopped without publishing."] },
		});
		const host = await openSdk(f, new AgentRegistry(), f.persistent(), PARENT);
		await seedJournal(host.sessionManager);
		const coordinator = new SecurityCoordinator(
			{
				cwd: repository,
				settings: f.settings().overlay({ "security.enabled": true }, { derived: true }),
				authStorage: f.auth,
				modelRegistry: f.registry,
				activeModel: mock.model,
				sessionId: host.sessionManager.getSessionId(),
				rootSessionId: host.sessionManager.getSessionId(),
				agentId: PARENT,
			},
			{
				openStore: () => SecurityStore.open(repository, { stateRoot: f.temp.join("security-state") }),
				gitAdapter: {
					root: async () => repository,
					headSha: async () => "a".repeat(40),
					resolveRef: async () => "a".repeat(40),
					diffTree: async () => "",
					status: async () => "",
					files: async () => ["src/app.ts"],
					untracked: async () => [],
				},
			},
		);
		const create = sdk.createAgentSession;
		let closed: { file: string; manager: AsyncJobManagerApi; identity: ResultIdentity } | undefined;
		const injectLateResult = spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const created = await create({ ...options, agentDir: f.temp.join("agent"), model: mock.model });
			const session = created.session;
			const id = options?.agentId;
			if (id === undefined) throw new Error("The security coordinator did not allocate a review owner");
			expect(AgentRegistry.global().get(id)?.session).toBe(session);
			session.agent.streamFn = mock.stream;
			const dispose = session.dispose.bind(session);
			spyOn(session, "dispose").mockImplementationOnce(async options => {
				const file = journalPath(session.sessionManager);
				const manager = managerOf(session);
				const queued = await completeOnQueue(session, id, DURABLE_RESULT);
				try {
					await dispose(options);
					closed = { file, manager, identity: queued.identity };
				} finally {
					queued.release();
				}
			});
			return created;
		});
		const mockApiSource = "result-receipt-security";
		registerMockApi(mockApiSource);
		try {
			const plan = await coordinator.preflight({
				outputRoot: f.temp.join("security-report"),
				model: mock.model,
				credentialId: account.credentialId,
			});
			const started = await coordinator.start({ planId: plan.id });
			const terminal = await coordinator.wait(started.operationId);
			if (terminal.phase !== "partial") {
				throw new Error(
					`Security coordinator ended in ${terminal.phase}: ${terminal.error ?? "no operation error"}`,
				);
			}
			if (!closed) throw new Error("The actual coordinator did not close with the queued review result");
			expect(host.isDisposed).toBe(false);
			expect(resultCount(host.sessionManager, DURABLE_RESULT)).toBe(0);
			expect(await diskResultCount(closed.file, repository, DURABLE_RESULT)).toBe(0);
			expect(closed.manager.getResultCustodyState(closed.identity)).toEqual({ kind: "held" });
		} finally {
			injectLateResult.mockRestore();
			unregisterCustomApis(mockApiSource);
			await host.dispose();
		}
	});

	it("closes only the worker warm-up result scope while the host result still delivers", async () => {
		await using f = await resultSessionFixture();
		const host = await openSdk(f, new AgentRegistry(), f.persistent(), PARENT);
		await seedJournal(host.sessionManager);
		const queuedHost = await completeOnQueue(host, PARENT, OTHER_RESULT);
		const create = sdk.createAgentSession;
		const warmUpReceipts: Array<Awaited<ReturnType<typeof completeOnQueue>>> = [];
		let warmUpSession: AgentSession | undefined;
		const injectWarmUpWork = spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const real = await create({
				...options,
				agentDir: f.temp.join("agent"),
				authStorage: f.auth,
				model: resultSessionModel,
				skipPythonPreflight: true,
			});
			warmUpSession = real.session;
			const ownerId = real.session.getAgentId();
			if (!ownerId) throw new Error("Worker warm-up did not register an owner");
			warmUpReceipts.push(await completeOnQueue(real.session, ownerId, DURABLE_RESULT));
			return real;
		});
		const warnings = spyOn(logger, "warn");
		const info = spyOn(logger, "info");
		try {
			await warmUpSubagentWorker({ cwd: f.temp.path(), settings: f.settings(), modelRegistry: f.registry });
			expect(warmUpReceipts).toHaveLength(1);
			expect(warmUpSession?.isDisposed).toBe(true);
			queuedHost.release();
			await pumpSdk(host);
			expect(resultCount(host.sessionManager, DURABLE_RESULT)).toBe(0);
			expect(resultCount(host.sessionManager, OTHER_RESULT)).toBe(1);
			expect(JSON.stringify([...warnings.mock.calls, ...info.mock.calls])).toContain("scope-closed");
		} finally {
			injectWarmUpWork.mockRestore();
			warnings.mockRestore();
			info.mockRestore();
			for (const receipt of warmUpReceipts) receipt.release();
			queuedHost.release();
			await host.dispose();
		}
	});

	it("keeps the sibling ACP root live across close and loads the former root's result once", async () => {
		await using f = await resultSessionFixture();
		const sessions: AgentSession[] = [];
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(connection, async cwd => {
			const session = await openSdk(f, new AgentRegistry(), SessionManager.create(cwd), PARENT);
			sessions.push(session);
			return session;
		});
		try {
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const first = await acp.newSession({ cwd: f.temp.path(), mcpServers: [] });
			await acp.newSession({ cwd: f.temp.path(), mcpServers: [] });
			const [toClose, sibling] = sessions;
			if (!toClose || !sibling) throw new Error("Expected both ACP roots");
			await seedJournal(toClose.sessionManager);
			await seedJournal(sibling.sessionManager);
			const file = journalPath(toClose.sessionManager);
			const originalJournal = toClose.sessionManager.getJournal();
			const queued = await completeOnQueue(toClose, PARENT, DURABLE_RESULT);
			try {
				await acp.closeSession({ sessionId: first.sessionId });
			} finally {
				queued.release();
			}
			const other = managerOf(sibling);
			const siblingJob = other.register("task", OTHER_RESULT, async () => OTHER_RESULT, { ownerId: PARENT });
			await other.getJob(siblingJob)?.promise;
			await pumpSdk(sibling);
			expect(resultCount(sibling.sessionManager, DURABLE_RESULT)).toBe(0);
			expect(resultCount(sibling.sessionManager, OTHER_RESULT)).toBe(1);
			await acp.loadSession({ sessionId: first.sessionId, cwd: f.temp.path(), mcpServers: [] });
			const restored = sessions[2];
			if (!restored) throw new Error("ACP did not construct a fresh root to load the transcript");
			expect(restored.sessionManager.getJournal()).not.toBe(originalJournal);
			expect(journalPath(restored.sessionManager)).toBe(file);
			await pumpSdk(restored);
			expect(await diskResultCount(file, f.temp.path(), DURABLE_RESULT)).toBe(1);
		} finally {
			await acp.dispose();
		}
	});
});
