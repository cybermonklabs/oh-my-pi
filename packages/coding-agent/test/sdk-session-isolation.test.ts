import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "@oh-my-pi/pi-coding-agent/async";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as secrets from "@oh-my-pi/pi-coding-agent/secrets";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { turnAbortKind } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { getSessionsDir, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { getActiveProfile, getConfigRootDir, setProfile } from "@oh-my-pi/pi-utils/dirs";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

async function withClearedSecretEnv<T>(run: () => Promise<T>): Promise<T> {
	const removed: Array<[string, string]> = [];
	for (const [name, value] of Object.entries(process.env)) {
		if (
			!value ||
			value.length < 8 ||
			!(secrets.SECRET_ENV_PATTERNS.test(name) || secrets.CONNECTION_URL_PASSWORD_RE.test(value))
		) {
			continue;
		}
		removed.push([name, value]);
		delete process.env[name];
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of removed) process.env[name] = value;
	}
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function withTempConfigRoot<T>(run: () => Promise<T>): Promise<T> {
	const originalProfile = getActiveProfile();
	const originalConfigDir = process.env.PI_CONFIG_DIR;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const configDirName = `.omp-sdk-session-${Snowflake.next()}`;
	try {
		process.env.PI_CONFIG_DIR = configDirName;
		setProfile(undefined);
		return await run();
	} finally {
		setProfile(undefined);
		restoreEnv("PI_CONFIG_DIR", originalConfigDir);
		restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
		setProfile(originalProfile);
		// Release the `<configRoot>/agent/models.db` cache so Windows can delete the root.
		closeModelCache();
		removeSyncWithRetries(path.join(os.homedir(), configDirName));
	}
}

function assistantText(session: AgentSession): string {
	return (session.messages.at(-1) as AssistantMessage).content
		.flatMap(block => (block.type === "text" ? [block.text] : []))
		.join(" ");
}

describe("createAgentSession session storage isolation", () => {
	const tempDirs: string[] = [];
	// One shared registry with an ambient-credential-free auth store skips the per-call
	// SQLite open and network model probe inside createAgentSession.
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedAuthStorage = await AuthStorage.create(":memory:");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage);
	});

	afterAll(() => {
		sharedAuthStorage.close();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		LocalProtocolHandler.resetOverrideForTests();
		for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
	});

	/** Creates `<tmp>/project` (with `.omp/secrets.yml` when given) and returns session options rooted there. */
	function setup(secretsYml?: string) {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-isolation-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
		if (secretsYml) fs.writeFileSync(path.join(cwd, ".omp", "secrets.yml"), secretsYml);
		const options = (extra: Partial<CreateAgentSessionOptions> = {}): CreateAgentSessionOptions => ({
			...bareSessionOptions(),
			cwd,
			agentDir,
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated(secretsYml !== undefined ? { "secrets.enabled": "on" } : {}),
			...extra,
		});
		return { tempDir, cwd, agentDir, options };
	}

	const subagent = (registry: CreateAgentSessionOptions["agentRegistry"], agentId: string, displayName: string) => ({
		agentRegistry: registry,
		agentId,
		agentDisplayName: displayName,
		parentTaskPrefix: agentId,
		parentAgentId: "Main",
		taskDepth: 1,
	});

	it("uses the provided agentDir for the default persistent session root", async () => {
		const { agentDir, options } = setup();
		const { session } = await createAgentSession(options());
		try {
			expect(session.sessionFile?.startsWith(path.join(agentDir, "sessions"))).toBe(true);
			expect(session.sessionFile?.startsWith(getSessionsDir())).toBe(false);
		} finally {
			await session.dispose();
		}
	});

	it("keeps subagent local:// mappings from replacing the process-global override", async () => {
		const { tempDir, options } = setup();
		const globalOptions = {
			getArtifactsDir: () => path.join(tempDir, "active-artifacts"),
			getSessionId: () => "active-session",
		};
		LocalProtocolHandler.setOverride(globalOptions);
		const { session } = await createAgentSession(
			options({
				toolNames: [],
				...subagent(new AgentRegistry(), "Tan-local-override-test", "tan"),
				localProtocolOptions: {
					getArtifactsDir: () => path.join(tempDir, "parent-artifacts"),
					getSessionId: () => "parent-session",
				},
			}),
		);
		try {
			expect(LocalProtocolHandler.resolveOptions()).toBe(globalOptions);
		} finally {
			await session.dispose();
		}
	});

	it("does not replace a newer registry generation when creation expected the id to be absent", async () => {
		const { options } = setup();
		const registry = new AgentRegistry();
		const replacement = registry.register({
			id: "shared-worker",
			displayName: "replacement B",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "idle",
		});
		await expect(
			createAgentSession(options({ ...subagent(registry, "shared-worker", "late A"), expectedAgentRef: null })),
		).rejects.toThrow("already owned by another session generation");
		expect(registry.get("shared-worker")).toBe(replacement);
		expect(replacement).toMatchObject({ status: "idle", session: null });
	});

	it("reclaims an unrevivable parked generation before a fresh same-id spawn", async () => {
		const { tempDir, options } = setup();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		const lifecycle = AgentLifecycleManager.global();
		const registry = AgentRegistry.global();
		const corpse = registry.register({
			id: "reused-worker",
			displayName: "dead generation",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: path.join(tempDir, "old-worker.jsonl"),
			status: "parked",
		});
		let session: AgentSession | undefined;
		try {
			({ session } = await createAgentSession(
				options({ ...subagent(registry, "reused-worker", "fresh generation"), expectedAgentRef: null }),
			));
			const replacement = registry.get("reused-worker");
			expect(replacement).not.toBe(corpse);
			expect(replacement?.session).toBe(session);
			// A fresh spawn is another session instance than the record it reclaimed.
			expect(corpse.instanceId).toBeString();
			expect(session.instanceId).toBeString();
			expect(session.instanceId).not.toBe(corpse.instanceId);
			expect(replacement?.instanceId).toBe(session.instanceId);
		} finally {
			await session?.dispose();
			await lifecycle.dispose();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("reuses the exact parked ref authorized for revival", async () => {
		const { tempDir, cwd, options } = setup();
		const sessionManager = SessionManager.create(cwd, tempDir);
		await sessionManager.ensureOnDisk();
		const sessionFile = sessionManager.getSessionFile();
		const registry = new AgentRegistry();
		const parked = registry.register({
			id: "revived-worker",
			displayName: "revived worker",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "parked",
		});
		// The id of the endpoint that parked, which the revive must carry over (attaching the session would
		// otherwise overwrite it).
		const parkedInstance = parked.instanceId;
		expect(parkedInstance).toBeString();
		const { session } = await createAgentSession(
			options({
				agentDir: undefined,
				sessionManager,
				...subagent(registry, "revived-worker", "revived worker"),
				expectedAgentRef: parked,
			}),
		);
		try {
			expect(registry.get("revived-worker")).toBe(parked);
			expect(parked).toMatchObject({ status: "running", session, sessionFile });
			// The revive of this exact parked record carries its session instance over.
			expect(parkedInstance).toBe(session.instanceId);
			expect(parked.instanceId).toBe(parkedInstance);
		} finally {
			await session.dispose();
		}
		expect(registry.get("revived-worker")).toBeUndefined();
	});

	it("starts a fresh spawn's session with the instance id its launch fixed before any job holds it", async () => {
		// If this regresses, a run launched before its task job registers mints another id, and messages held for
		// the launch (addressed to the launch's id) never reach its session.
		const { options } = setup();
		const registry = new AgentRegistry();
		const { session } = await createAgentSession(
			options({
				...subagent(registry, "early-worker", "early worker"),
				expectedAgentRef: null,
				instanceId: "early-launch-1",
			}),
		);
		try {
			expect(session.instanceId).toBe("early-launch-1");
			expect(registry.get("early-worker")?.instanceId).toBe("early-launch-1");
		} finally {
			await session.dispose();
		}
	});

	it("starts a fresh spawn's session with the instance id its queued launch job fixed", async () => {
		const { options } = setup();
		const registry = new AgentRegistry();
		const jobs = new AsyncJobManager({});
		const start = Promise.withResolvers<string>();
		jobs.register("task", "launched-worker", () => start.promise, {
			id: "launched-worker",
			agentId: "launched-worker",
			queued: true,
			agentInstanceId: "launch-instance-1",
		});
		const { session } = await createAgentSession(
			options({
				...subagent(registry, "launched-worker", "launched worker"),
				asyncJobManager: jobs,
				expectedAgentRef: null,
			}),
		);
		try {
			expect(session.instanceId).toBe("launch-instance-1");
			expect(registry.get("launched-worker")?.instanceId).toBe("launch-instance-1");
		} finally {
			await session.dispose();
			start.resolve("done");
			await jobs.dispose();
		}
	});

	it("suspends the exact Vibe owner scope before global lifecycle teardown", async () => {
		VibeSessionRegistry.resetGlobalForTests();
		const { options } = setup();
		const { session } = await createAgentSession(options());
		const suspend = vi.spyOn(VibeSessionRegistry.global(), "suspendScope");
		const lifecycleDispose = vi.spyOn(AgentLifecycleManager.global(), "dispose");
		const parentSessionId = session.sessionManager.getSessionId();
		const parentSessionFile = session.sessionManager.getSessionFile();

		await session.dispose();

		expect(suspend).toHaveBeenCalledWith(
			{ ownerId: "Main", parentSessionId, parentSessionFile },
			session.asyncJobManager,
			"stop",
		);
		expect(suspend.mock.invocationCallOrder[0]).toBeLessThan(lifecycleDispose.mock.invocationCallOrder[0]);
	});

	it("stops the turns of its Vibe workers at its teardown", async () => {
		// If this regresses, the parent's teardown cuts a worker's turn off: the worker's branch stays restorable, and
		// `/restart` or `omp --restore` relaunches it as a plain task, though a vibe turn a restart interrupts is not
		// resumed (`docs/vibe-mode.md`).
		VibeSessionRegistry.resetGlobalForTests();
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-vibe-teardown-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: path.join(tempDir, "agent"),
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated(),
			sessionManager,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		const manager = session.asyncJobManager;
		if (!manager) throw new Error("Expected the session to own a job manager");
		// A worker turn in flight: a job of the parent under a worker record in the parent's scope, which
		// `registerRecordForTests` keys by the `test-parent-session` id and no session file.
		vi.spyOn(sessionManager, "getSessionId").mockReturnValue("test-parent-session");
		const turnAbortReason = Promise.withResolvers<unknown>();
		const jobId = manager.register(
			"task",
			"vibe worker turn",
			({ signal }) => {
				const ended = Promise.withResolvers<string>();
				signal.addEventListener(
					"abort",
					() => {
						turnAbortReason.resolve(signal.reason);
						ended.resolve("stopped");
					},
					{ once: true },
				);
				return ended.promise;
			},
			{ ownerId: MAIN_AGENT_ID },
		);
		VibeSessionRegistry.global().registerRecordForTests({ id: "worker", ownerId: MAIN_AGENT_ID, jobId });

		await session.dispose();

		// `turnAbortKind` reads the shutdown symbol as a stop too, so the reason must not be the shutdown's.
		const reason = await turnAbortReason.promise;
		expect(reason).not.toBe(ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		expect(turnAbortKind(reason)).toBe("stop");
	});

	it("wires the discovered TTSR manager into the created session", async () => {
		const { options } = setup();
		const rulePath = "/tmp/sdk-ttsr-rule.md";
		const rule = {
			name: "sdk-ttsr-rule",
			path: rulePath,
			content: "Avoid forbidden output",
			condition: ["forbidden"],
			scope: ["text"],
			_source: { provider: "test", providerName: "test", path: rulePath, level: "project" as const },
		};
		const { session } = await createAgentSession(options({ rules: [rule] }));
		try {
			expect(session.ttsrManager?.checkDelta("forbidden", { source: "text" }).map(match => match.name)).toEqual([
				rule.name,
			]);
		} finally {
			await session.dispose();
		}
	});

	it("loads configured secrets per session alongside built-in credential redaction", async () => {
		await withClearedSecretEnv(async () => {
			const configuredSecret = "sdk-secret-token-123456";
			const { cwd, options } = setup("");
			const without = (await createAgentSession(options())).session;
			try {
				expect(without.obfuscator?.hasSecrets()).toBe(true);
				expect(without.obfuscator?.obfuscate(configuredSecret)).toBe(configuredSecret);
			} finally {
				await without.dispose();
			}
			fs.writeFileSync(path.join(cwd, ".omp", "secrets.yml"), `- type: plain\n  content: ${configuredSecret}\n`);
			const withSecrets = (await createAgentSession(options())).session;
			try {
				expect(withSecrets.obfuscator?.obfuscate(configuredSecret)).not.toContain(configuredSecret);
			} finally {
				await withSecrets.dispose();
			}
		});
	});

	it("keeps assistant secrets masked across reloads", async () => {
		await withClearedSecretEnv(() =>
			withTempConfigRoot(async () => {
				const secret = "sdk-secret-token-123456";
				const { cwd, agentDir, options } = setup(`- type: plain\n  content: ${secret}\n`);
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				const obfuscator = new secrets.SecretObfuscator(
					[{ type: "plain", content: secret }],
					await secrets.getSecretPlaceholderKey(agentDir),
				);
				const masked = obfuscator.obfuscate(`token ${secret}`);
				const initialManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
				initialManager.appendMessage({
					...createAssistantMessage(masked),
					api: model.api,
					provider: model.provider,
					model: model.id,
				});
				await initialManager.flush();
				const sessionFile = initialManager.getSessionFile()!;
				await initialManager.close();

				const sessionManager = await SessionManager.open(sessionFile, path.dirname(sessionFile));
				const { session } = await createAgentSession(options({ sessionManager, model }));
				try {
					expect(assistantText(session)).toBe(masked);
					await session.reload();
					expect(assistantText(session)).toBe(masked);
				} finally {
					await session.dispose();
				}
			}),
		);
	});

	// Only configured entries requiring stable keyed tokens should create the key at startup.
	it.each([
		{ name: "no secrets file", yml: "", createsKey: false },
		{
			name: "replace-mode secret",
			yml: "- type: plain\n  mode: replace\n  content: replace-only-secret-123456\n",
			createsKey: false,
		},
		{ name: "ignored short (<8 char) secret", yml: "- type: plain\n  content: abc\n", createsKey: false },
		{ name: "obfuscate-mode secret", yml: "- type: plain\n  content: obfuscate-secret-123456\n", createsKey: true },
	])("placeholder key with $name", async ({ yml, createsKey }) => {
		await withClearedSecretEnv(async () => {
			const { agentDir, options } = setup(yml);
			const { session } = await createAgentSession(options());
			try {
				expect(await Bun.file(path.join(agentDir, "secret-placeholder.key")).exists()).toBe(createsKey);
			} finally {
				await session.dispose();
			}
		});
	});

	it("stores placeholder keys under the configured agentDir", async () => {
		await withClearedSecretEnv(() =>
			withTempConfigRoot(async () => {
				const { agentDir, options } = setup("- type: plain\n  content: agent-dir-secret-123456\n");
				const { session } = await createAgentSession(options());
				try {
					expect(fs.existsSync(path.join(agentDir, "secret-placeholder.key"))).toBe(true);
					expect(fs.existsSync(path.join(getConfigRootDir(), "secret-placeholder.key"))).toBe(false);
				} finally {
					await session.dispose();
				}
			}),
		);
	});
});

describe("a helper session's end releases the agents under it once its own dispose stopped them", () => {
	const tempDirs: string[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		for (const tempDir of tempDirs.splice(0)) {
			removeSyncWithRetries(tempDir);
		}
	});

	/** A helper session for a host session (a `/security` scan) under the agent id `Helper`, with its own job manager. */
	async function openHelper() {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-helper-end-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			cwd,
			agentDir: path.join(tempDir, "agent"),
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			agentId: "Helper",
			agentDisplayName: "helper",
			bindProcessState: false,
		});
		const manager = session.asyncJobManager;
		if (!manager) throw new Error("Expected the helper session to own a job manager");
		return { helper: session, manager };
	}

	/**
	 * A keep-alive `task` subagent of the helper whose run is still going: registered `running` with its live session.
	 * `finalize` settles its run's end as the task executor does after a stop, a resumable abort, with a release hook
	 * (an isolated run's patch capture and worktree cleanup) that must run once when the agent ends.
	 */
	function runningSubagent(id: string) {
		const disposals: Array<AgentSessionDisposeOptions | undefined> = [];
		const disposed = Promise.withResolvers<void>();
		const session = {
			dispose: async (options?: AgentSessionDisposeOptions) => {
				disposals.push(options);
				disposed.resolve();
			},
		} as unknown as AgentSession;
		AgentRegistry.global().register({
			id,
			displayName: "task",
			kind: "sub",
			parentId: "Helper",
			session,
			status: "running",
		});
		let revivals = 0;
		let releaseHooks = 0;
		const finalize = () =>
			finalizeSubagentLifecycle({
				id,
				session,
				aborted: true,
				abortKind: "signal",
				keepAlive: true,
				isolated: false,
				agentIdleTtlMs: 0,
				reviveSession: async () => {
					revivals++;
					return session;
				},
				onRelease: async () => {
					releaseHooks++;
				},
			});
		return {
			disposals,
			disposed: disposed.promise,
			finalize,
			revivals: () => revivals,
			releaseHooks: () => releaseHooks,
		};
	}

	it("releases a subagent whose run the helper's own dispose ended and adopted, so nothing revives it", async () => {
		// If this regresses, the helper releases the agents under it before its own dispose stops its jobs: the stop
		// ends a subagent's run, whose finalize adopts the subagent idle with its live session after that release, and
		// nothing releases it any more, so a message wakes it into a billed turn under the ended helper.
		const { helper, manager } = await openHelper();
		const sub = runningSubagent("Helper-Sub");
		let adoptedDuringDispose = false;
		// The subagent's run is a background job of the helper: the helper's dispose stops it, and the run finalizes.
		manager.register(
			"task",
			"subagent run",
			async ({ signal }) => {
				const stopped = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => stopped.resolve(), { once: true });
				await stopped.promise;
				await sub.finalize();
				adoptedDuringDispose = AgentLifecycleManager.global().has("Helper-Sub");
				return "stopped";
			},
			{ ownerId: "Helper", agentId: "Helper-Sub" },
		);

		await helper.dispose({ ownedJobsEnd: "stop" });

		expect(adoptedDuringDispose).toBe(true);
		expect(AgentRegistry.global().get("Helper-Sub")).toBeUndefined();
		expect(AgentLifecycleManager.global().has("Helper-Sub")).toBe(false);
		expect(sub.disposals).toEqual([{ ownedJobsEnd: "stop" }]);
		await expect(AgentLifecycleManager.global().ensureLive("Helper-Sub")).rejects.toThrow("Unknown agent");
		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "Helper-Sub", body: "Go on." });
		expect(receipt.outcome).toBe("failed");
		expect(sub.revivals()).toBe(0);
		expect(sub.releaseHooks()).toBe(1);
	});

	it("stops and releases a subagent whose run outlives the helper's wait for its jobs, so its finalize does not adopt it", async () => {
		// If this regresses, a subagent whose run the helper's dispose stopped but did not see end within its bounded
		// wait stays registered with its live session after the helper's end, and the run's later finalize adopts it:
		// a live agent under an ended helper that nothing releases. Or the finalize, run while the release disposes the
		// subagent's session, adopts it and the release's unregister drops that adoption without its release hook: an
		// isolated run's patch capture and worktree cleanup never run.
		const { helper, manager } = await openHelper();
		const sub = runningSubagent("Helper-Sub");
		const finalized = Promise.withResolvers<void>();
		// The subagent's run is a background job of the helper that the stop does not end: it ends only once its
		// session is disposed, after the helper's dispose stopped waiting for its jobs.
		manager.register(
			"task",
			"subagent run",
			async () => {
				await sub.disposed;
				await sub.finalize();
				finalized.resolve();
				return "stopped";
			},
			{ ownerId: "Helper", agentId: "Helper-Sub" },
		);

		await helper.dispose({ ownedJobsEnd: "stop" });

		expect(sub.disposals[0]).toEqual({ ownedJobsEnd: "stop" });
		expect(AgentRegistry.global().get("Helper-Sub")).toBeUndefined();
		await finalized.promise;
		expect(AgentRegistry.global().get("Helper-Sub")).toBeUndefined();
		expect(AgentLifecycleManager.global().has("Helper-Sub")).toBe(false);
		expect(sub.revivals()).toBe(0);
		expect(sub.releaseHooks()).toBe(1);
	}, 30_000);

	it("still disposes the helper when releasing the agents under it fails", async () => {
		// If this regresses, a lifecycle step that rejects (the release of the helper's agents, as a worker thread's
		// lifecycle proxy once rejected it) skips the helper's own dispose: its turn, its jobs, its kernels and its
		// browser tabs stay.
		class RejectingLifecycle extends AgentLifecycleManager {
			override releaseUnder(): Promise<void> {
				return Promise.reject(new Error("the agents under the helper cannot be released here"));
			}
		}
		AgentLifecycleManager.installGlobal(new RejectingLifecycle());
		const { helper, manager } = await openHelper();
		let jobSignal: AbortSignal | undefined;
		manager.register(
			"task",
			"background work",
			async ({ signal }) => {
				jobSignal = signal;
				const stopped = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => stopped.resolve(), { once: true });
				await stopped.promise;
				return "stopped";
			},
			{ ownerId: "Helper" },
		);

		const [disposal] = await Promise.allSettled([helper.dispose({ ownedJobsEnd: "stop" })]);

		// The helper's own dispose ran: it stopped its job and disposed its job manager.
		expect(jobSignal?.aborted).toBe(true);
		expect(turnAbortKind(jobSignal?.reason)).toBe("stop");
		expect(() => manager.register("task", "late work", async () => "late")).toThrow("Async job manager is disposed");
		// The failed release is logged; the dispose itself completes.
		expect(disposal?.status).toBe("fulfilled");
	});
});
