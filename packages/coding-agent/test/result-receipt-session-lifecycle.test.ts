import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { ResultIdentity } from "@oh-my-pi/pi-coding-agent/async/result-custody";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { SecurityCoordinator } from "@oh-my-pi/pi-coding-agent/security/coordinator";
import { SecurityStore } from "@oh-my-pi/pi-coding-agent/security/store";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { reopenParkedSubagent } from "@oh-my-pi/pi-coding-agent/task/subagent-revive";
import { warmUpSubagentWorker } from "@oh-my-pi/pi-coding-agent/thread/worker-warm-up";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import {
	diskResultCount,
	journalPath,
	resultCount,
	type ResultSessionFixture,
	resultSessionFixture,
	resultSessionModel,
	seedJournal,
} from "./helpers/result-receipt-session";
import { userMsg } from "./utilities";

const PARENT = "ReceiptParent";
const WORKER = "ReceiptChild";
const WORKER_RESULT = "CHILD_RESULT_AFTER_DURABLE_LIFECYCLE_CHANGE";
const OTHER_RESULT = "RESULT_FROM_THE_OTHER_ROOT";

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
		cacheWarming: false,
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
		const job = manager.getJob(jobId);
		if (!job) throw new Error(`Test job ${jobId} did not register`);
		await job.promise;
		expect(session.yieldQueue.has("async-result")).toBe(true);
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
		const store = await reopenParkedSubagent(ref.id, ref.sessionFile, undefined);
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
	for (const mode of [
		"normal park",
		"failed attachment before retry",
		"restore through a cold reviver",
		"reopen an aborted ref",
	] as const) {
		it(`${mode} restores the result once in the verified worker journal`, async () => {
			await using f = await resultSessionFixture();
			await using tree = await parkedFixture(f);
			const queued = await completeOnQueue(tree.child, WORKER, WORKER_RESULT);
			try {
				if (mode === "reopen an aborted ref") {
					expect(await tree.lifecycle.release(WORKER, tree.ref, { tombstone: true })).toBe(true);
					expect(tree.registry.get(WORKER)?.status).toBe("aborted");
				} else {
					await tree.lifecycle.park(WORKER);
					expect(tree.registry.get(WORKER)?.status).toBe("parked");
				}
				queued.release();
				expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(0);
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
					expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(0);
				}
				if (mode === "restore through a cold reviver") {
					// Drop the in-process adoption while keeping the parked registration and its exact journal path.
					const coldLifecycle = new AgentLifecycleManager(tree.registry);
					try {
						await coldLifecycle.ensureLive(WORKER, {
							expectedSessionFile: tree.file,
							reviverFactory: async ref => () => tree.revive(ref),
						});
						const live = tree.live();
						if (!live) throw new Error("Cold restore never attached the journal");
						await pumpSdk(live);
						expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(1);
					} finally {
						await coldLifecycle.dispose();
					}
					return;
				}
				await tree.lifecycle.ensureLive(
					WORKER,
					mode === "reopen an aborted ref"
						? {
								reviverFactory: async ref => () => tree.revive(tree.registry.get(ref.id) ?? ref),
							}
						: undefined,
				);
				const live = tree.live();
				if (!live) throw new Error("Revival did not create an SDK session");
				expect(live.sessionManager.getJournal()).not.toBe(tree.originalJournal);
				await pumpSdk(live);
				expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(1);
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
		const queued = await completeOnQueue(tree.child, WORKER, WORKER_RESULT);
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
			expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(0);
		} finally {
			allowAttachment.resolve();
			await pending;
		}
		expect(tree.registry.get(WORKER)?.status).toBe("idle");
		await pumpSdk(provisional);
		expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(1);
	});

	it("parks and revives an earlier branch that does not contain the original launch", async () => {
		await using f = await resultSessionFixture();
		await using tree = await parkedFixture(f);
		const store = tree.child.sessionManager;
		const selected = store.getLeafId();
		if (!selected) throw new Error("The seeded worker has no branch to retain");
		const launch = store.appendMessage(userMsg("Later launch excluded by the fork"));
		await store.flush();
		const queued = await completeOnQueue(tree.child, WORKER, WORKER_RESULT);
		try {
			expect(await tree.child.fork(selected)).toBe(true);
			const fork = journalPath(store);
			expect(fork).not.toBe(tree.file);
			await tree.lifecycle.park(WORKER);
			queued.release();
			expect(tree.registry.get(WORKER)?.sessionFile).toBe(fork);
			await tree.lifecycle.ensureLive(WORKER, { expectedSessionFile: fork });
			const revived = tree.live();
			if (!revived) throw new Error("Revival did not attach the selected branch");
			expect(revived.sessionManager.getJournal()).not.toBe(tree.originalJournal);
			expect(revived.sessionManager.getBranch().some(entry => entry.id === selected)).toBe(true);
			expect(revived.sessionManager.getEntry(launch)).toBeUndefined();
			await pumpSdk(revived);
			expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(0);
			expect(await diskResultCount(fork, f.temp.path(), WORKER_RESULT)).toBe(1);
		} finally {
			queued.release();
		}
	});

	it("holds a parked result when that agent never revives", async () => {
		await using f = await resultSessionFixture();
		await using tree = await parkedFixture(f);
		const queued = await completeOnQueue(tree.child, WORKER, WORKER_RESULT);
		try {
			await tree.lifecycle.park(WORKER);
			queued.release();
			await pumpSdk(tree.parent);
			expect(resultCount(tree.parent.sessionManager, WORKER_RESULT)).toBe(0);
			expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(0);
			expect(managerOf(tree.parent).getResultCustodyState(queued.identity)).toEqual({ kind: "held" });
		} finally {
			queued.release();
		}
	});

	it("retires a replaced generation without sending a late offer into either wrong transcript", async () => {
		await using f = await resultSessionFixture();
		await using tree = await parkedFixture(f);
		const queued = await completeOnQueue(tree.child, WORKER, WORKER_RESULT);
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
			expect(resultCount(replacementStore, WORKER_RESULT)).toBe(0);
			expect(await diskResultCount(tree.file, f.temp.path(), WORKER_RESULT)).toBe(0);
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
			const held = await completeOnQueue(first, PARENT, WORKER_RESULT);
			try {
				await first.dispose();
				held.release();
				const secondJobs = managerOf(second);
				const id = secondJobs.register("task", OTHER_RESULT, async () => OTHER_RESULT, { ownerId: PARENT });
				await secondJobs.getJob(id)?.promise;
				await pumpSdk(second);
				expect(resultCount(second.sessionManager, WORKER_RESULT)).toBe(0);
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
			const a = await completeOnQueue(first, PARENT, WORKER_RESULT);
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
				expect(resultCount(reopenedSecond.sessionManager, WORKER_RESULT)).toBe(0);
				expect(resultCount(reopenedFirst.sessionManager, WORKER_RESULT)).toBe(1);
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
		await fs.mkdir(path.dirname(workingFile), { recursive: true });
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
				const queued = await completeOnQueue(session, id, WORKER_RESULT);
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
			expect(resultCount(host.sessionManager, WORKER_RESULT)).toBe(0);
			expect(await diskResultCount(closed.file, repository, WORKER_RESULT)).toBe(0);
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
			warmUpReceipts.push(await completeOnQueue(real.session, ownerId, WORKER_RESULT));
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
			expect(resultCount(host.sessionManager, WORKER_RESULT)).toBe(0);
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
			const queued = await completeOnQueue(toClose, PARENT, WORKER_RESULT);
			try {
				await acp.closeSession({ sessionId: first.sessionId });
			} finally {
				queued.release();
			}
			const other = managerOf(sibling);
			const siblingJob = other.register("task", OTHER_RESULT, async () => OTHER_RESULT, { ownerId: PARENT });
			await other.getJob(siblingJob)?.promise;
			await pumpSdk(sibling);
			expect(resultCount(sibling.sessionManager, WORKER_RESULT)).toBe(0);
			expect(resultCount(sibling.sessionManager, OTHER_RESULT)).toBe(1);
			await acp.loadSession({ sessionId: first.sessionId, cwd: f.temp.path(), mcpServers: [] });
			const restored = sessions[2];
			if (!restored) throw new Error("ACP did not construct a fresh root to load the transcript");
			expect(restored.sessionManager.getJournal()).not.toBe(originalJournal);
			expect(journalPath(restored.sessionManager)).toBe(file);
			await pumpSdk(restored);
			expect(await diskResultCount(file, f.temp.path(), WORKER_RESULT)).toBe(1);
		} finally {
			await acp.dispose();
		}
	});
});
