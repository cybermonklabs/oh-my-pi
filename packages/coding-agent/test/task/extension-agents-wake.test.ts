/**
 * `pi.agents` of a main session against its real subagents, in each state an extension can find one in. Transcripts in
 * files and in SQLite always; in PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name
 * a throwaway database.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionAgentsApi, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import { LEASE_BACKENDS, openLeaseDb } from "../session/sql-session-lease-fixture";

const workspace = useMockWorkspace("omp-extension-agents-wake-", "test/extension-agents-wake", { jobs: true });

interface Host extends AsyncDisposable {
	readonly root: AgentSession;
	/** `pi.agents` as each of the session's extensions holds it. */
	readonly agents: ExtensionAgentsApi;
	readonly otherAgents: ExtensionAgentsApi;
	/** Holds every reply from now on until the returned function runs. */
	holdReplies(): () => void;
	spawn(name: string): Promise<void>;
}

/** A main session with two extensions, wired as `omp` wires its own, on `sessionFile` or a new transcript. */
async function openHost(options: { storage?: SessionStorage; sessionFile?: string } = {}): Promise<Host> {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	let gate = Promise.resolve();
	const model = createMockModel({
		handler: async (): Promise<MockResponse> => {
			await gate;
			return { content: ["done"] };
		},
	});
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	mockDiscovery([{ name: "task", description: "Test task", systemPrompt: "Reply directly.", source: "bundled" }]);
	const settings = quietWorkerSettings({
		"task.isolation.enabled": false,
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const apis: ExtensionAgentsApi[] = [];
	const extension = (name: string): PreparedExtension => ({
		path: workspace.join(name),
		resolvedPath: workspace.join(name),
		error: null,
		factory: api => {
			api.on("session_start", (_event, context) => {
				if (context.agent.kind === "main") apis.push(api.agents);
			});
		},
	});
	const { session: root } = await createAgentSession({
		cwd,
		authStorage,
		model,
		modelRegistry,
		settings,
		sessionManager: options.sessionFile
			? await SessionManager.open(options.sessionFile, undefined, options.storage)
			: SessionManager.create(cwd, workspace.join("sessions"), options.storage),
		toolNames: ["task"],
		preloadedPreparedExtensions: [extension("one.ts"), extension("two.ts")],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
	});
	await initializeExtensions(root, {
		reportSendError: (_action, error) => {
			throw error;
		},
		reportRuntimeError: error => {
			throw new Error(error.error);
		},
	});
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory({ session: root, authStorage, modelRegistry, settings, enableLsp: false }),
		() => 0,
	);
	const [agents, otherAgents] = apis;
	if (!agents || !otherAgents) throw new Error("The session's extensions did not start");
	return {
		root,
		agents,
		otherAgents,
		holdReplies() {
			const held = Promise.withResolvers<void>();
			gate = held.promise;
			return held.resolve;
		},
		async spawn(name) {
			await root
				.getToolByName("task")!
				.execute("call", { context: "c", tasks: [{ agent: "task", name, task: "Write a reply." }] });
			await root.asyncJobManager?.waitForAll();
		},
		async [Symbol.asyncDispose]() {
			await root.dispose();
			authStorage.close();
		},
	};
}

/** What the live agent `id` was asked after its first task, in order. */
function askedOf(id: string): string[] {
	return localSession(AgentRegistry.global().get(id)?.session)
		.messages.filter(message => message.role === "user")
		.map(message =>
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
		)
		.slice(1);
}

describe("pi.agents reaches a subagent", () => {
	it("that is idle or parked, on the one session it has", async () => {
		await using host = await openHost();
		await host.spawn("Worker");
		const live = AgentRegistry.global().get("Worker")?.session;
		expect(host.agents.get("Worker")).toMatchObject({ id: "Worker", status: "idle", kind: "sub" });
		await host.agents.prompt("Worker", "first");
		expect(AgentRegistry.global().get("Worker")?.session).toBe(live!);
		expect(askedOf("Worker")).toEqual(["first"]);

		await AgentLifecycleManager.global().park("Worker");
		expect(host.agents.get("Worker")).toMatchObject({ status: "parked" });
		expect(await host.agents.ensureLive("Worker")).toMatchObject({ id: "Worker", status: "idle" });
		await host.agents.prompt("Worker", "second");
		expect(askedOf("Worker")).toEqual(["first", "second"]);
	}, 60_000);

	it("that is at work, within the turn it runs", async () => {
		await using host = await openHost();
		await host.spawn("Worker");
		const live = localSession(AgentRegistry.global().get("Worker")?.session);
		const release = host.holdReplies();
		const turn = host.agents.prompt("Worker", "long work");
		await vi.waitFor(() => expect(live.isStreaming).toBe(true));
		expect(await host.agents.ensureLive("Worker")).toMatchObject({ id: "Worker", status: "running" });
		await host.agents.prompt("Worker", "steered");
		await host.agents.prompt("Worker", "afterwards", { deliverAs: "followUp" });
		release();
		await turn;
		await live.waitForIdle();
		expect(AgentRegistry.global().get("Worker")?.session).toBe(live);
		expect(askedOf("Worker")).toEqual(["long work", "steered", "afterwards"]);
	}, 60_000);

	it("that was killed, only when a call names it", async () => {
		await using host = await openHost();
		await host.spawn("Worker");
		const sessionFile = host.root.sessionManager.getSessionFile()!;
		await AgentLifecycleManager.global().release("Worker", undefined, { tombstone: true });
		expect(host.agents.list()).toContainEqual(expect.objectContaining({ id: "Worker", status: "aborted" }));

		await registerPersistedSubagents(AgentRegistry.global(), sessionFile);
		await expect(host.agents.ensureLive("Nobody", { parentSessionFile: sessionFile })).rejects.toThrow(
			/not visible to this session/,
		);
		expect(host.agents.get("Worker")).toMatchObject({ status: "aborted" });

		await host.agents.prompt("Worker", "go on");
		expect(askedOf("Worker")).toEqual(["go on"]);
	}, 60_000);

	it("once when two extensions wake it together, with the message of each", async () => {
		await using host = await openHost();
		await host.spawn("Worker");
		await AgentLifecycleManager.global().park("Worker");
		const [one, two] = await Promise.all([host.agents.ensureLive("Worker"), host.otherAgents.ensureLive("Worker")]);
		expect(one).toEqual(two);
		await AgentLifecycleManager.global().park("Worker");
		await Promise.all([host.agents.prompt("Worker", "from one"), host.otherAgents.prompt("Worker", "from two")]);
		await localSession(AgentRegistry.global().get("Worker")?.session).waitForIdle();
		expect(askedOf("Worker").sort()).toEqual(["from one", "from two"]);
	}, 60_000);

	it("or tells the caller that the message did not arrive", async () => {
		await using host = await openHost();
		await expect(host.agents.prompt("Nobody", "hello")).rejects.toThrow(/not visible to this session/);

		await host.spawn("Closing");
		localSession(AgentRegistry.global().get("Closing")?.session).beginDispose();
		await expect(host.agents.prompt("Closing", "hello")).rejects.toThrow(/dropped/i);

		await host.spawn("Gone");
		await AgentLifecycleManager.global().park("Gone");
		await fs.rm(host.agents.get("Gone")!.sessionFile!);
		await expect(host.agents.prompt("Gone", "hello")).rejects.toThrow();
	}, 60_000);

	it.each(["/new", "a switch"] as const)(
		"of the session that %s left, in its own transcript",
		async change => {
			await using host = await openHost();
			await host.spawn("Worker");
			const workerFile = host.agents.get("Worker")!.sessionFile!;
			const next = SessionManager.create(workspace.join("home", "work"), workspace.join("sessions"));
			await next.ensureOnDisk();
			const nextFile = next.getSessionFile()!;
			await next.close();
			await AgentLifecycleManager.global().park("Worker");

			const wake = host.agents.prompt("Worker", "during the change");
			expect(change === "/new" ? await host.root.newSession() : await host.root.switchSession(nextFile)).toBe(true);
			await wake;
			expect(askedOf("Worker")).toEqual(["during the change"]);
			await AgentLifecycleManager.global().park("Worker");

			const current = host.root.sessionManager.getSessionFile()!;
			expect(await host.agents.ensureLive("Worker", { parentSessionFile: current })).toMatchObject({
				sessionFile: workerFile,
			});
			await host.agents.prompt("Worker", "after the change");
			expect(askedOf("Worker")).toEqual(["during the change", "after the change"]);
			expect(await fs.readFile(workerFile, "utf8")).toContain("after the change");
			expect(host.agents.list().filter(ref => ref.kind === "sub")).toHaveLength(1);
		},
		60_000,
	);
});

describe.each([{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS])(
	"pi.agents reaches a subagent of an earlier process ($adapter)",
	({ adapter, url }) => {
		it.skipIf(!url)(
			"parked or killed, and rescans the session's transcripts once for it",
			async () => {
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
				const sessionFile = await (async () => {
					const storage = await db?.open({ load: false });
					await using host = await openHost({ storage });
					await host.spawn("Worker");
					await host.agents.prompt("Worker", "in the first process");
					await host.spawn("Killed");
					await AgentLifecycleManager.global().release("Killed", undefined, { tombstone: true });
					return host.root.sessionManager.getSessionFile()!;
				})();
				await AgentLifecycleManager.global().dispose();
				AgentLifecycleManager.resetGlobalForTests();
				AgentRegistry.resetGlobalForTests();

				await using host = await openHost({ storage: await db?.open({ load: false }), sessionFile });
				expect(host.agents.get("Worker")).toBeUndefined();
				expect(await host.agents.ensureLive("Worker", { parentSessionFile: sessionFile })).toMatchObject({
					id: "Worker",
					status: "idle",
				});
				expect(host.agents.get("Killed")).toMatchObject({ status: "aborted" });
				await host.agents.prompt("Worker", "in the second process");
				expect(askedOf("Worker")).toEqual(["in the first process", "in the second process"]);
				await host.agents.prompt("Killed", "go on");
				expect(askedOf("Killed")).toEqual(["go on"]);
			},
			60_000,
		);
	},
);
