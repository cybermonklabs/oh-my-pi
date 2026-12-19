import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import {
	createMockModel,
	type MockHandler,
	type MockResponseSource,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { $ } from "bun";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import * as sdk from "../../src/sdk";
import {
	createNativeSecurityProvenance,
	DEFAULT_SECURITY_GIT_ADAPTER,
	SecurityCoordinator,
	type SecurityGitAdapter,
	type SecurityScanBundle,
	SecurityStore,
} from "../../src/security";
import { getSecurityCoordinator, securityScanAgentId } from "../../src/security/coordinator";
import type { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionDisposeOptions } from "../../src/session/agent-session-types";
import { SessionManager } from "../../src/session/session-manager";

const MOCK_SOURCE_ID = "security-coordinator-test";
let temporaryRoot = "";
let registryRoot = "";
let repositoryRoot = "";
let stateRoot = "";
let credentialStore: AuthCredentialStore | null = null;
let authStorage: AuthStorage;
let settings: Settings;
let modelRegistry: ModelRegistry;
let credentialId = 0;

const gitAdapter: SecurityGitAdapter = {
	root: async () => repositoryRoot,
	headSha: async () => "a".repeat(40),
	resolveRef: async (_cwd, refName) => (refName === "base" ? "b".repeat(40) : "c".repeat(40)),
	diffTree: async () => "fixture-diff",
	status: async () => "",
	files: async () => ["src/app.ts"],
	untracked: async () => [],
};

// Credentials and the bundled-model view are immutable fixtures. Keep their SQLite
// store and registry for the suite; repository/store state remains fresh per test.
beforeAll(async () => {
	registryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-coordinator-auth-"));
	credentialStore = await SqliteAuthCredentialStore.open(path.join(registryRoot, "agent.db"));
	authStorage = new AuthStorage(credentialStore);
	await authStorage.credentials.set("openai-codex", {
		type: "oauth",
		access: "fixture-access-token",
		refresh: "fixture-refresh-token",
		expires: Date.now() + 60 * 60_000,
		accountId: "workspace-fixture",
		email: "security@example.invalid",
		orgId: "workspace-fixture",
		orgName: "pro",
	});
	const account = authStorage.oauth.accounts("openai-codex")[0];
	if (!account) throw new Error("expected fixture OAuth account");
	credentialId = account.credentialId;
	modelRegistry = new ModelRegistry(authStorage, path.join(registryRoot, "models.yml"));
});

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-coordinator-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	stateRoot = path.join(temporaryRoot, "state");
	await fs.mkdir(path.join(repositoryRoot, "src"), { recursive: true });
	await Bun.write(path.join(repositoryRoot, "src", "app.ts"), "export const app = true;\n");
	settings = Settings.isolated({ "security.enabled": true, "compaction.enabled": false });
	registerMockApi(MOCK_SOURCE_ID);
});

afterEach(async () => {
	vi.restoreAllMocks();
	unregisterCustomApis(MOCK_SOURCE_ID);
	settings.cancelPendingSaves();
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

afterAll(async () => {
	credentialStore?.close();
	credentialStore = null;
	await fs.rm(registryRoot, { recursive: true, force: true });
});

function storeFactory(): Promise<SecurityStore> {
	return SecurityStore.open(repositoryRoot, { stateRoot });
}

const FIXTURE_PUBLICATION = {
	findings: [
		{
			rule_id: "fixture.command-injection",
			title: "Untrusted command reaches a shell",
			summary: "A fixture value is interpolated into a shell command.",
			severity: "high",
			confidence: "high",
			category: "command-injection",
			locations: [{ path: "src/app.ts", start_line: 1, role: "sink" }],
			evidence: [{ label: "shell sink", explanation: "Fixture evidence" }],
			remediation: "Use an argument-vector API.",
			validation: "validated",
		},
	],
	coverage: { completeness: "complete" },
	report: "# Fixture security report\n\nOne validated finding.\n",
};

function coordinatorWithMockSession(responses: MockResponseSource, handler?: MockHandler) {
	const mock = createMockModel({
		id: "security-mock",
		provider: "openai-codex",
		responses,
		handler,
	});
	const coordinator = new SecurityCoordinator(
		{
			cwd: repositoryRoot,
			settings,
			authStorage,
			modelRegistry,
			activeModel: mock.model,
			sessionId: "parent-session",
			agentId: "Main",
			// The host's own job manager, as `security_scan` and `/security` pass: the scan, its child, runs its
			// reviewers there.
			asyncJobManager: new AsyncJobManager({ maxRunningJobs: () => 8 }),
		},
		{ openStore: storeFactory, gitAdapter },
	);
	return { coordinator, mock };
}

/**
 * A scan whose coordinator delegates to a security-reviewer worker, ends its turn while the
 * worker runs as a background job, and publishes once the worker's result is delivered.
 */
const reviewerScanHandler: MockHandler = context => {
	if (context.tools?.some(tool => tool.name === "yield")) {
		return {
			delayMs: 200,
			content: [
				{
					type: "toolCall",
					name: "yield",
					arguments: { type: "result", data: { coverage_summary: "Reviewed src/app.ts" } },
				},
			],
		};
	}
	const toolResults = context.messages.filter(message => message.role === "toolResult");
	if (toolResults.some(message => message.toolName === "security_publish")) {
		return { content: ["Security publication completed."] };
	}
	if (!toolResults.some(message => message.toolName === "task")) {
		return {
			content: [
				{
					type: "toolCall",
					name: "task",
					arguments: {
						context: "Review the fixture repository.",
						tasks: [{ task: "Review src/app.ts", solutionSpace: "open" }],
					},
				},
			],
		};
	}
	if (context.messages.at(-1)?.role === "toolResult") {
		return { content: ["Waiting for the security-reviewer result."] };
	}
	return { content: [{ type: "toolCall", name: "security_publish", arguments: FIXTURE_PUBLICATION }] };
};

describe("native security coordinator", () => {
	test("preflight accepts provider-owned Bedrock auth without an OAuth row", async () => {
		const bedrockModel = getBundledModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		if (!bedrockModel) throw new Error("Expected bundled Bedrock model");
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: bedrockModel,
			},
			{ openStore: storeFactory, gitAdapter },
		);
		const plan = await coordinator.preflight();
		expect(plan.account).toEqual({ provider: "amazon-bedrock", api: "bedrock-converse-stream" });
	});

	test("scripted mock model publishes a canonical completed scan and restartable session", async () => {
		const { coordinator, mock } = coordinatorWithMockSession([
			{ content: [{ type: "toolCall", name: "security_publish", arguments: FIXTURE_PUBLICATION }] },
			{ content: ["Security publication completed."] },
		]);
		const createdPlan = await coordinator.preflight({ credentialId, model: mock.model });
		const started = await coordinator.start({ planId: createdPlan.id });
		const terminal = await coordinator.wait(started.operationId);
		expect(terminal.phase).toBe("completed");
		expect(terminal.findingCount).toBe(1);
		const bundle = await (await storeFactory()).getBundle(terminal.scanId);
		expect(bundle?.scan.status).toBe("completed");
		expect(bundle?.findings).toHaveLength(1);
		expect(terminal.sessionFile).toBeDefined();
		if (!terminal.sessionFile) throw new Error("expected persisted security session");
		const reopened = await SessionManager.open(terminal.sessionFile, undefined, undefined, {
			initialCwd: repositoryRoot,
		});
		expect(reopened.getSessionId()).toBeTruthy();
	});

	test("waits for background security-reviewer workers before ending the scan", async () => {
		// Coordinator delegates, ends its turn while the worker runs as a background
		// job, and publishes only once the worker's result is delivered back.
		const { coordinator, mock } = coordinatorWithMockSession([], reviewerScanHandler);
		const plan = await coordinator.preflight({ credentialId, model: mock.model });
		const started = await coordinator.start({ planId: plan.id });
		const terminal = await coordinator.wait(started.operationId);
		expect(terminal).toMatchObject({ phase: "completed", findingCount: 1 });
	});

	test("ends only the agents the scan spawned, leaving the host session's subagents and agent lifecycle", async () => {
		// If this regresses, the scan session's end tears down the process-global agent lifecycle as the host's own end
		// does: it releases the host session's adopted subagents while the host goes on, and replaces the lifecycle,
		// whose next owner has no reviver for the host's parked subagents.
		const lifecycle = AgentLifecycleManager.global();
		const registry = AgentRegistry.global();
		let hostSubDisposals = 0;
		const hostSub = {
			dispose: async () => {
				hostSubDisposals++;
			},
		} as unknown as AgentSession;
		const hostRef = registry.register({
			id: "Host-Sub",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: hostSub,
			status: "idle",
		});
		lifecycle.adopt("Host-Sub", { idleTtlMs: 0 }, hostRef);
		const adopt = vi.spyOn(lifecycle, "adopt");
		const registered: AgentRef[] = [];
		const unsubscribe = registry.onChange(event => {
			if (event.type === "registered") registered.push(event.ref);
		});
		try {
			const { coordinator, mock } = coordinatorWithMockSession([], reviewerScanHandler);
			const plan = await coordinator.preflight({ credentialId, model: mock.model });
			const started = await coordinator.start({ planId: plan.id });
			expect(await coordinator.wait(started.operationId)).toMatchObject({ phase: "completed" });

			expect(registry.get("Host-Sub")).toBe(hostRef);
			expect(hostRef.session).toBe(hostSub);
			expect(hostSubDisposals).toBe(0);
			expect(AgentLifecycleManager.global()).toBe(lifecycle);
			expect(lifecycle.has("Host-Sub", hostRef)).toBe(true);
			// The security-reviewer agents the scan adopted are released with it.
			// The scan joined the host's tree: a child of the host's `Main`, never a top-level agent.
			const scanRef = registered.find(ref => ref.displayName === "security");
			if (!scanRef) throw new Error("Expected the scan session to register its own agent");
			expect({ kind: scanRef.kind, parentId: scanRef.parentId }).toEqual({ kind: "sub", parentId: MAIN_AGENT_ID });
			const scanAgentId = scanRef.id;
			const reviewers = registered.filter(ref => ref.parentId === scanAgentId).map(ref => ref.id);
			expect(reviewers).not.toEqual([]);
			expect(adopt.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining(reviewers));
			for (const id of reviewers) expect(registry.get(id)).toBeUndefined();
		} finally {
			unsubscribe();
			await AgentLifecycleManager.global().release("Host-Sub", hostRef);
		}
	});

	test("a scan cancelled while a security-reviewer runs leaves no reviewer adopted or live", async () => {
		// If this regresses, the scan's end releases the agents under it before its own dispose stops the reviewer's
		// job: the stop ends the reviewer's run as a resumable abort, its finalize adopts the reviewer idle with its live
		// session, and nothing releases it any more, so a message wakes a reviewer of an ended scan into a billed turn.
		const reviewerRuns = Promise.withResolvers<void>();
		const handler: MockHandler = context => {
			const tools = context.tools ?? [];
			if (tools.length > 0 && !tools.some(tool => tool.name === "security_publish")) {
				// The reviewer works until the scan's end stops it.
				reviewerRuns.resolve();
				return { delayMs: 600_000, content: ["Reviewing src/app.ts."] };
			}
			if (!context.messages.some(message => message.role === "toolResult" && message.toolName === "task")) {
				return {
					content: [
						{
							type: "toolCall",
							name: "task",
							arguments: {
								context: "Review the fixture repository.",
								tasks: [{ task: "Review src/app.ts", solutionSpace: "open" }],
							},
						},
					],
				};
			}
			return { content: ["Waiting for the security-reviewer result."] };
		};
		const registry = AgentRegistry.global();
		const registered: AgentRef[] = [];
		const unsubscribe = registry.onChange(event => {
			if (event.type === "registered") registered.push(event.ref);
		});
		let reviewers: string[] = [];
		try {
			const { coordinator, mock } = coordinatorWithMockSession([], handler);
			// The reviewer's model (the scan's, by `task.agentModelOverrides`) resolves to the scripted mock.
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock.model]);
			const plan = await coordinator.preflight({ credentialId, model: mock.model });
			const started = await coordinator.start({ planId: plan.id });
			const scanEnd = coordinator.wait(started.operationId);
			const first = await Promise.race([
				reviewerRuns.promise.then(() => "a reviewer runs"),
				scanEnd.then(() => "the scan ended"),
			]);
			expect(first).toBe("a reviewer runs");
			const scanAgentId = registered.find(ref => ref.displayName === "security")?.id;
			if (!scanAgentId) throw new Error("Expected the scan session to register its own agent");
			reviewers = registered.filter(ref => ref.parentId === scanAgentId).map(ref => ref.id);
			expect(reviewers).not.toEqual([]);
			expect(reviewers.map(id => registry.get(id)?.status)).toEqual(reviewers.map(() => "running"));

			expect(await coordinator.cancel(started.operationId)).toBeTrue();
			expect(await scanEnd).toMatchObject({ phase: "cancelled" });

			const lifecycle = AgentLifecycleManager.global();
			expect(reviewers.filter(id => lifecycle.has(id) || Boolean(registry.get(id)?.session))).toEqual([]);
		} finally {
			unsubscribe();
			for (const id of reviewers) await AgentLifecycleManager.global().release(id);
		}
	}, 30_000);

	test("records a terminal failure when initial scan persistence fails", async () => {
		const mock = createMockModel({ id: "security-mock", provider: "openai-codex" });
		const store = await storeFactory();
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
			},
			{
				openStore: async () => store,
				gitAdapter,
				createSession: async () => {
					throw new Error("session must not launch when persistence fails");
				},
			},
		);
		const plan = await coordinator.preflight({ credentialId, model: mock.model });
		vi.spyOn(store, "putBundle").mockRejectedValue(new Error("security store unavailable"));
		const started = await coordinator.start({ planId: plan.id });
		await expect(coordinator.wait(started.operationId)).rejects.toThrow("security store unavailable");
		expect(await coordinator.status(started.operationId)).toMatchObject({
			phase: "failed",
			error: "security store unavailable",
		});
	});

	test("cancellation before session launch has no inference side effects", async () => {
		let sessionCreations = 0;
		const mock = createMockModel({ id: "security-mock", provider: "openai-codex" });
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
				sessionId: "parent-session",
			},
			{
				openStore: storeFactory,
				gitAdapter,
				createSession: async () => {
					sessionCreations++;
					throw new Error("session must not launch after cancellation");
				},
			},
		);
		const createdPlan = await coordinator.preflight({ credentialId, model: mock.model });
		const started = await coordinator.start({ planId: createdPlan.id });
		expect(await coordinator.cancel(started.operationId)).toBeTrue();
		const terminal = await coordinator.wait(started.operationId);
		expect(terminal.phase).toBe("cancelled");
		expect(sessionCreations).toBe(0);
		expect(mock.calls).toHaveLength(0);
		const bundle = await (await storeFactory()).getBundle(terminal.scanId);
		expect(bundle?.scan.status).toBe("cancelled");
	});

	test("mid-review cancellation aborts the session and retains an honest partial record", async () => {
		const promptStarted = Promise.withResolvers<void>();
		const promptFinished = Promise.withResolvers<void>();
		let abortCalls = 0;
		const mock = createMockModel({ id: "security-mock", provider: "openai-codex" });
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
				sessionId: "parent-session",
			},
			{
				openStore: storeFactory,
				gitAdapter,
				createSession: async () => ({
					prompt: async () => {
						promptStarted.resolve();
						await promptFinished.promise;
						throw new Error("review interrupted");
					},
					waitForIdle: async () => undefined,
					hasPendingAsyncWork: () => false,
					settleAsyncWork: async () => undefined,
					abort: async () => {
						abortCalls++;
						promptFinished.resolve();
					},
					dispose: async () => undefined,
				}),
			},
		);
		const createdPlan = await coordinator.preflight({ credentialId, model: mock.model });
		const started = await coordinator.start({ planId: createdPlan.id });
		await promptStarted.promise;
		expect(await coordinator.cancel(started.operationId)).toBeTrue();
		const terminal = await coordinator.wait(started.operationId);
		expect(terminal.phase).toBe("cancelled");
		expect(abortCalls).toBe(1);
		const bundle = await (await storeFactory()).getBundle(terminal.scanId);
		expect(bundle?.scan.status).toBe("cancelled");
		expect(bundle?.findings).toEqual([]);
	});
	test("ends the scan session with a stop of its jobs, as the host session goes on", async () => {
		// If this regresses to a bare dispose, the scan session's own task jobs abort with the job manager's shutdown
		// reason, as a process exit ends them, and their subagents record a process exit that did not happen.
		const disposals: Array<AgentSessionDisposeOptions | undefined> = [];
		const mock = createMockModel({ id: "security-mock", provider: "openai-codex" });
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
				sessionId: "parent-session",
			},
			{
				openStore: storeFactory,
				gitAdapter,
				createSession: async () => ({
					prompt: async () => true,
					waitForIdle: async () => undefined,
					hasPendingAsyncWork: () => false,
					settleAsyncWork: async () => undefined,
					abort: async () => undefined,
					dispose: async options => {
						disposals.push(options);
					},
				}),
			},
		);
		const plan = await coordinator.preflight({ credentialId, model: mock.model });
		const started = await coordinator.start({ planId: plan.id });
		await coordinator.wait(started.operationId);
		expect(disposals).toEqual([{ ownedJobsEnd: "stop" }]);
	});
	test("ref-diff execution checks out the immutable head and supplies the exact diff", async () => {
		await $`git init --initial-branch=main`.cwd(repositoryRoot).quiet();
		await $`git config user.name Fixture`.cwd(repositoryRoot).quiet();
		await $`git config user.email fixture@example.invalid`.cwd(repositoryRoot).quiet();
		// The checked-out head is compared byte-for-byte; Git for Windows'
		// system `core.autocrlf=true` would check it out as CRLF.
		await $`git config core.autocrlf false`.cwd(repositoryRoot).quiet();
		await $`git add src/app.ts`.cwd(repositoryRoot).quiet();
		await $`git commit -m base`.cwd(repositoryRoot).quiet();
		const baseRevision = (await $`git rev-parse HEAD`.cwd(repositoryRoot).text()).trim();
		await Bun.write(path.join(repositoryRoot, "src", "app.ts"), "export const app = 'head';\n");
		await $`git add src/app.ts`.cwd(repositoryRoot).quiet();
		await $`git commit -m head`.cwd(repositoryRoot).quiet();
		const headRevision = (await $`git rev-parse HEAD`.cwd(repositoryRoot).text()).trim();
		const mock = createMockModel({ id: "security-mock", provider: "openai-codex" });
		let executionRoot = "";
		let request = "";
		let reviewedContent = "";
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
			},
			{
				openStore: storeFactory,
				gitAdapter: DEFAULT_SECURITY_GIT_ADAPTER,
				createSession: async input => {
					executionRoot = input.executionRoot;
					return {
						prompt: async text => {
							request = text;
							reviewedContent = await Bun.file(path.join(input.executionRoot, "src", "app.ts")).text();
							return true;
						},
						waitForIdle: async () => undefined,
						hasPendingAsyncWork: () => false,
						settleAsyncWork: async () => undefined,
						abort: async () => undefined,
						dispose: async () => undefined,
					};
				},
			},
		);
		const plan = await coordinator.preflight({
			credentialId,
			model: mock.model,
			target: { kind: "ref_diff", baseRevision, headRevision },
		});
		const started = await coordinator.start({ planId: plan.id });
		const terminal = await coordinator.wait(started.operationId);
		expect(terminal.phase).toBe("partial");
		expect(executionRoot).not.toBe(repositoryRoot);
		expect(reviewedContent).toBe("export const app = 'head';\n");
		expect(request).toContain("Requested base-to-head diff");
		expect(request).toContain("+export const app = 'head';");
		await expect(fs.stat(executionRoot)).rejects.toThrow();
	});

	test("restart recovery reconciles an interrupted persisted operation", async () => {
		const { coordinator, mock } = coordinatorWithMockSession([]);
		const plan = await coordinator.preflight({ credentialId, model: mock.model });
		const store = await storeFactory();
		const operationId = "secop_restart_fixture";
		const scanId = "secscan_restartfixture";
		const provenance = createNativeSecurityProvenance({
			createdAt: "2026-07-29T00:00:00.000Z",
			account: plan.account,
			planFingerprint: plan.fingerprint,
			workflowFingerprint: plan.workflowFingerprint,
			operationId,
		});
		const interrupted: SecurityScanBundle = {
			scan: {
				documentType: "omp-security.scan",
				schemaVersion: "1.0",
				id: scanId,
				projectKey: store.projectKey,
				status: "running",
				createdAt: plan.createdAt,
				startedAt: "2026-07-29T00:00:00.000Z",
				plan,
				target: plan.target,
				producer: provenance.producer,
				provenance,
				findingIds: [],
				coverage: {
					mode: "repository",
					completeness: "unknown",
					inventoryStrategy: "repository",
					includePaths: [],
					excludePaths: [],
					surfaces: [],
					explicitExclusions: [],
					deferred: [{ id: "scan-pending", reason: "Security review is still running" }],
				},
			},
			findings: [],
		};
		await store.putBundle(interrupted);
		const restarted = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
			},
			{ openStore: storeFactory, gitAdapter },
		);
		expect(await restarted.status(operationId)).toMatchObject({
			operationId,
			scanId,
			phase: "failed",
			error: "Security scan was interrupted by a process restart",
		});
		expect((await store.getBundle(scanId))?.scan).toMatchObject({
			status: "failed",
			error: "Security scan was interrupted by a process restart",
		});
		expect((await restarted.listOperations()).map(operation => operation.operationId)).toContain(operationId);
	});

	describe("the scan session", () => {
		/** Record every session `createAgentSession` makes, with its options and its system prompt as created. */
		function recordCreatedSessions(): { options: sdk.CreateAgentSessionOptions; prompt: string[] }[] {
			const created: { options: sdk.CreateAgentSessionOptions; prompt: string[] }[] = [];
			const create = sdk.createAgentSession;
			vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
				const result = await create(options);
				created.push({ options: options ?? {}, prompt: [...result.session.systemPrompt] });
				return result;
			});
			return created;
		}

		test("gives two roots that share a working directory and session id their own coordinator", () => {
			// If this regresses, the second root reuses the first root's coordinator, and its scans carry the first
			// root's owner token: they belong to the wrong tree.
			const host = { cwd: repositoryRoot, settings, authStorage, modelRegistry, sessionId: "shared-session" };
			const first = getSecurityCoordinator({ ...host, rootOwner: "root-one" });
			expect(getSecurityCoordinator({ ...host, rootOwner: "root-two" })).not.toBe(first);
			// Control: the same root gets its coordinator back.
			expect(getSecurityCoordinator({ ...host, rootOwner: "root-one" })).toBe(first);
		});

		test("an unrelated top-level session's plain close keeps a scan a subagent hosts, with its running reviewers", async () => {
			// If this regresses, a scan that a subagent of another root runs (as on a worker thread, where it is never
			// one of the main thread's roots) loses its reviewers to an unrelated session's close under the same id.
			const registry = AgentRegistry.global();
			// The host: a subagent of a root whose owner token its tree carries.
			registry.register({
				id: "Task-Host",
				displayName: "task",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				rootOwner: "host-root-owner",
				session: { dispose: async () => {} } as unknown as AgentSession,
				status: "running",
			});
			const reviewerRuns = Promise.withResolvers<void>();
			const handler: MockHandler = context => {
				const tools = context.tools ?? [];
				if (tools.length > 0 && !tools.some(tool => tool.name === "security_publish")) {
					reviewerRuns.resolve();
					return { delayMs: 600_000, content: ["Reviewing src/app.ts."] };
				}
				if (!context.messages.some(message => message.role === "toolResult" && message.toolName === "task")) {
					return {
						content: [
							{
								type: "toolCall",
								name: "task",
								arguments: {
									context: "Review the fixture repository.",
									tasks: [{ task: "Review src/app.ts", solutionSpace: "open" }],
								},
							},
						],
					};
				}
				return { content: ["Waiting for the security-reviewer result."] };
			};
			const registered: AgentRef[] = [];
			const unsubscribe = registry.onChange(event => {
				if (event.type === "registered") registered.push(event.ref);
			});
			let reviewers: string[] = [];
			try {
				const mock = createMockModel({ id: "security-mock", provider: "openai-codex", responses: [], handler });
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock.model]);
				const coordinator = new SecurityCoordinator(
					{
						cwd: repositoryRoot,
						settings,
						authStorage,
						modelRegistry,
						activeModel: mock.model,
						sessionId: "task-host-session",
						agentId: "Task-Host",
						rootOwner: "host-root-owner",
						rootSessionId: "host-root-session",
						asyncJobManager: new AsyncJobManager({ maxRunningJobs: () => 8 }),
					},
					{ openStore: storeFactory, gitAdapter },
				);
				const plan = await coordinator.preflight({ credentialId, model: mock.model });
				const started = await coordinator.start({ planId: plan.id });
				const scanEnd = coordinator.wait(started.operationId);
				await reviewerRuns.promise;
				const scanId = securityScanAgentId((await coordinator.status(started.operationId))?.scanId ?? "");
				reviewers = registered.filter(ref => ref.parentId === scanId).map(ref => ref.id);
				expect(reviewers).not.toEqual([]);

				// An unrelated top-level session under the same `Main` id, with its own registry, closes plainly.
				const { session: unrelated } = await sdk.createAgentSession({
					cwd: repositoryRoot,
					authStorage,
					modelRegistry,
					model: mock.model,
					settings: Settings.isolated({ "compaction.enabled": false }),
					sessionManager: SessionManager.inMemory(repositoryRoot),
					agentRegistry: new AgentRegistry(),
					bindProcessState: false,
					disableExtensionDiscovery: true,
					enableMCP: false,
					enableLsp: false,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
				});
				await unrelated.dispose();

				expect(reviewers.map(id => registry.get(id)?.status)).toEqual(reviewers.map(() => "running"));
				expect(await coordinator.cancel(started.operationId)).toBeTrue();
				expect(await scanEnd).toMatchObject({ phase: "cancelled" });
				// Control: the scan's own end releases them.
				expect(reviewers.filter(id => Boolean(registry.get(id)?.session))).toEqual([]);
			} finally {
				unsubscribe();
				for (const id of reviewers) await AgentLifecycleManager.global().release(id);
				await AgentLifecycleManager.global().release("Task-Host");
				registry.unregister?.("Task-Host");
			}
		}, 30_000);

		test("joins the host's agent tree under its own registered id, its reviewers counted in the host's root session", async () => {
			// If this regresses, the scan's agents are released under an id nothing registers (they outlive the scan),
			// or the reviewers sit outside the host root's tree and its cost total.
			const created = recordCreatedSessions();
			const registry = AgentRegistry.global();
			const registered: AgentRef[] = [];
			const unsubscribe = registry.onChange(event => {
				if (event.type === "registered") registered.push(event.ref);
			});
			try {
				const mock = createMockModel({
					id: "security-mock",
					provider: "openai-codex",
					responses: [],
					handler: reviewerScanHandler,
				});
				const coordinator = new SecurityCoordinator(
					{
						cwd: repositoryRoot,
						settings,
						authStorage,
						modelRegistry,
						activeModel: mock.model,
						sessionId: "host-session",
						agentId: "Main",
						rootOwner: "host-root-owner",
						rootSessionId: "host-root-session",
						asyncJobManager: new AsyncJobManager({ maxRunningJobs: () => 8 }),
					},
					{ openStore: storeFactory, gitAdapter },
				);
				const plan = await coordinator.preflight({ credentialId, model: mock.model });
				const started = await coordinator.start({ planId: plan.id });
				const terminal = await coordinator.wait(started.operationId);
				expect(terminal).toMatchObject({ phase: "completed" });
				const scan = created.find(entry => entry.options.agentDisplayName === "security");
				if (!scan) throw new Error("Expected the scan session");
				const scanId = securityScanAgentId(terminal.scanId);
				expect({
					agentId: scan.options.agentId,
					parentTaskPrefix: scan.options.parentTaskPrefix,
					parentAgentId: scan.options.parentAgentId,
					agentRootOwner: scan.options.agentRootOwner,
					rootSessionId: scan.options.rootSessionId,
					taskDepth: scan.options.taskDepth,
				}).toEqual({
					agentId: scanId,
					parentTaskPrefix: scanId,
					parentAgentId: MAIN_AGENT_ID,
					agentRootOwner: "host-root-owner",
					rootSessionId: "host-root-session",
					taskDepth: undefined,
				});
				// Its reviewers join the host root's tree, and the scan's end released them.
				const reviewers = registered.filter(ref => ref.parentId === scanId);
				expect(reviewers).not.toEqual([]);
				expect(reviewers.map(ref => ref.rootOwner)).toEqual(reviewers.map(() => "host-root-owner"));
				for (const ref of reviewers) expect(registry.get(ref.id)).toBeUndefined();
			} finally {
				unsubscribe();
			}
		});

		for (const [label, overrides] of [
			["the default personality and delegation", {}],
			["a pragmatic personality and eager delegation", { personality: "pragmatic", "task.eager": "always" }],
		] as const) {
			test(`renders its system prompt as a top-level session's, under ${label}`, async () => {
				// If this regresses, the scan, now a child of the host, renders a subagent's prompt (no personality, the
				// subagent flag, no eager task steering), unlike the top-level helper the shipping release ran.
				settings = Settings.isolated({ "security.enabled": true, "compaction.enabled": false, ...overrides });
				const created = recordCreatedSessions();
				const { coordinator, mock } = coordinatorWithMockSession([
					{ content: [{ type: "toolCall", name: "security_publish", arguments: FIXTURE_PUBLICATION }] },
					{ content: ["Security publication completed."] },
				]);
				const plan = await coordinator.preflight({ credentialId, model: mock.model });
				const started = await coordinator.start({ planId: plan.id });
				expect(await coordinator.wait(started.operationId)).toMatchObject({ phase: "completed" });
				const scan = created.find(entry => entry.options.agentDisplayName === "security");
				if (!scan) throw new Error("Expected the scan session");
				// The same session made top-level: the scan's options without the ones that make it a child.
				const {
					parentTaskPrefix: _prefix,
					parentAgentId: _parent,
					agentRootOwner: _owner,
					rootSessionId: _root,
					asyncJobManager: _jobs,
					mainPromptFraming: _framing,
					...topLevel
				} = scan.options as sdk.CreateAgentSessionOptions & { mainPromptFraming?: boolean };
				const { session: reference } = await sdk.createAgentSession({
					...topLevel,
					sessionManager: SessionManager.inMemory(repositoryRoot),
					bindProcessState: false,
				});
				try {
					expect(scan.prompt).toEqual(reference.systemPrompt);
				} finally {
					await reference.dispose({ ownedJobsEnd: "stop" });
				}
			});
		}
	});
});
