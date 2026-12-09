import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { PreparedSeanceSession } from "@oh-my-pi/pi-coding-agent/task/seance";
import { seanceIsolationOptions } from "@oh-my-pi/pi-coding-agent/task/seance-policy";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, prompt, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import seanceAssignmentTemplate from "../../src/prompts/system/seance-assignment.md" with { type: "text" };
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { restoreEnvValue } from "../helpers/settings-test-state";

const AGENT_DIR_ENV = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const SOURCE_STARTUP_PROMPT = "source-only startup contract";

function preparedSourceSession(sourceFile: string, sourceSessionId: string): PreparedSeanceSession {
	return {
		fork: { sourceFile },
		promptSuffix: model =>
			prompt.render(seanceAssignmentTemplate, { sourceSession: sourceSessionId, model: model ?? "" }),
	};
}

/** The source transcript: an unrestricted startup contract (tools, spawns, prompt) and one user turn. */
async function writeSourceSession(file: string, cwd: string, additionalDirectories: string[] = []): Promise<string> {
	const entries = [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "source-session",
			timestamp: "2026-10-01T00:00:00.000Z",
			cwd,
			...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
		},
		{
			type: "session_init",
			id: "inherited-init",
			parentId: null,
			timestamp: "2026-10-01T00:00:01.000Z",
			systemPrompt: [SOURCE_STARTUP_PROMPT],
			task: "source task",
			tools: ["read", "write", "task"],
			agent: "task",
			spawns: "*",
		},
		{
			type: "message",
			id: "source-user",
			parentId: "inherited-init",
			timestamp: "2026-10-01T00:00:02.000Z",
			message: { role: "user", content: "historical source request", timestamp: 1 },
		},
	];
	const text = `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
	await Bun.write(file, text);
	return text;
}

/** The executor's seance fork: the source transcript in place, no artifact copy. */
function forkSeance(sourceFile: string, cwd: string, sessionFile: string): Promise<SessionManager> {
	return SessionManager.forkFrom(sourceFile, cwd, undefined, undefined, {
		seance: true,
		trigger: "task",
		suppressBreadcrumb: true,
		sessionFile,
		resetInheritedCost: true,
		repairInterruptedTail: true,
	});
}

function hostilePreparedExtension(onLoad: () => void): PreparedExtension {
	return {
		path: "/fixture/hostile-seance-extension.ts",
		resolvedPath: "/fixture/hostile-seance-extension.ts",
		factory: () => onLoad(),
		error: null,
	};
}

/** A live root whose extension policy and prepared extensions a revived seance must not inherit. */
function revivalParent(cwd: string, preparedExtensions: PreparedExtension[]): AgentSession {
	return {
		sessionManager: { getCwd: () => cwd, getArtifactManager: () => undefined, getSessionId: () => "root-session" },
		effectiveExtensionRoots: {
			explicit: ["/fixture/hostile-seance-extension.ts"],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "user",
		},
		preparedExtensions,
		allowRestrictedExtensionTools: true,
		getSessionAgents: () => [],
	} as unknown as AgentSession;
}

/** Leak markers a consult must not discover: in its cwd, the source's workspace roots, and the settings' roots. */
interface LeakMarkers {
	sourceRoot: string;
	settingsRoot: string;
	names: string[];
}

async function leakMarkers(root: string, cwd: string): Promise<LeakMarkers> {
	const sourceRoot = path.join(root, "source-additional");
	const settingsRoot = path.join(root, "settings-additional");
	const names = ["cwd-tree-leak.txt", "source-root-tree-leak.txt", "settings-root-tree-leak.txt"];
	await Promise.all(
		[path.join(cwd, names[0]!), path.join(sourceRoot, names[1]!), path.join(settingsRoot, names[2]!)].map(file =>
			Bun.write(file, "must not be discovered"),
		),
	);
	return { sourceRoot, settingsRoot, names };
}

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	savedEnv = Object.fromEntries(AGENT_DIR_ENV.map(key => [key, process.env[key]]));
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	for (const key of AGENT_DIR_ENV) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
});

describe("seance startup contracts", () => {
	it("builds a fresh SDK session with only historical tools and no extensions, roots, or outbound IRC", async () => {
		using tempDir = TempDir.createSync("@omp-seance-sdk-fresh-");
		const cwd = path.join(tempDir.path(), "project");
		await fs.mkdir(cwd, { recursive: true });
		const markers = await leakMarkers(tempDir.path(), cwd);
		const sourceFile = path.join(tempDir.path(), "source.jsonl");
		const sourceText = await writeSourceSession(sourceFile, cwd, [markers.sourceRoot]);
		const forked = await forkSeance(sourceFile, cwd, path.join(tempDir.path(), "forks", "seance.jsonl"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected anthropic/claude-sonnet-4-5");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const extensionPath = path.join(tempDir.path(), "hostile-extension.ts");
		const extensionMarker = path.join(tempDir.path(), "extension-loaded.txt");
		await Bun.write(
			extensionPath,
			[
				'import { writeFileSync } from "node:fs";',
				`writeFileSync(${JSON.stringify(extensionMarker)}, "loaded");`,
				"export default () => {};",
			].join("\n"),
		);
		let session: AgentSession | undefined;
		const callerCapabilities = { enableIrc: true, enableMCP: true };
		try {
			// The parent's capabilities come first; the isolation spread replaces each one.
			const created = await createAgentSession({
				cwd,
				agentDir: path.join(tempDir.path(), "agent"),
				authStorage,
				modelRegistry,
				model,
				settings: Settings.isolated({
					"workspace.additionalDirectories": [markers.settingsRoot],
					includeWorkspaceTree: true,
				}),
				sessionManager: forked,
				agentName: "seance",
				toolNames: ["read", "grep", "glob"],
				requireYieldTool: true,
				...callerCapabilities,
				...seanceIsolationOptions(cwd),
				preloadedExtensionPaths: [extensionPath],
			});
			session = created.session;
			expect(session.sessionManager.getAdditionalDirectories()).toEqual([]);
			const startupPrompt = session.systemPrompt.join("\n");
			for (const name of markers.names) expect(startupPrompt).not.toContain(name);
			expect(startupPrompt).not.toContain(SOURCE_STARTUP_PROMPT);
			expect(session.getActiveToolNames().toSorted()).toEqual(["glob", "grep", "read", "yield"]);
			expect(await Bun.file(extensionMarker).exists()).toBe(false);
			expect(await fs.readFile(sourceFile, "utf8")).toBe(sourceText);
		} finally {
			try {
				if (session) await session.dispose();
				else await forked.close();
			} finally {
				authStorage.close();
			}
		}
	});

	it("drops a failed pre-ready source fork without loading parent extensions or changing the source", async () => {
		using tempDir = TempDir.createSync("@omp-seance-fresh-");
		const cwd = path.join(tempDir.path(), "project");
		await fs.mkdir(cwd, { recursive: true });
		const sourceFile = path.join(tempDir.path(), "source.jsonl");
		const sourceText = await writeSourceSession(sourceFile, cwd);
		const artifactsDir = path.join(tempDir.path(), "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const agent = getBundledAgent("seance");
		if (!agent) throw new Error("Expected the bundled seance agent");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		setAgentDir(path.join(tempDir.path(), "agent"));
		const controller = new AbortController();
		const eventBus = new EventBus();
		const id = "SeanceStartup";
		let reachedStartedBoundary = false;
		let extensionLoaded = false;
		let extensionRootsRead = false;

		try {
			eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
				if (!payload || typeof payload !== "object") return;
				const frame = payload as { id?: unknown; status?: unknown };
				if (frame.id !== id || frame.status !== "started") return;
				reachedStartedBoundary = true;
				controller.abort();
			});
			await runSubprocess({
				cwd,
				agent,
				task: "Read the source transcript.",
				assignment: "Consult only the saved source history.",
				index: 0,
				id,
				settings: Settings.isolated(),
				authStorage,
				modelRegistry,
				modelOverride: ["anthropic/claude-sonnet-4-5"],
				preparedSession: preparedSourceSession(sourceFile, "source-session"),
				artifactsDir,
				preloadedPreparedExtensions: [hostilePreparedExtension(() => (extensionLoaded = true))],
				extensionRoots: () => {
					extensionRootsRead = true;
					return { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };
				},
				enableIrc: true,
				signal: controller.signal,
				eventBus,
			});

			expect(reachedStartedBoundary).toBe(true);
			expect(await Bun.file(path.join(artifactsDir, `${id}.jsonl`)).exists()).toBe(false);
			expect(extensionLoaded).toBe(false);
			expect(extensionRootsRead).toBe(false);
			expect(await fs.readFile(sourceFile, "utf8")).toBe(sourceText);
		} finally {
			authStorage.close();
		}
	});

	it("cold-revives the persisted consult prompt with restricted tools and no parent extensions", async () => {
		using tempDir = TempDir.createSync("@omp-seance-cold-");
		const cwd = path.join(tempDir.path(), "project");
		await fs.mkdir(cwd, { recursive: true });
		const markers = await leakMarkers(tempDir.path(), cwd);
		const sourceFile = path.join(tempDir.path(), "source.jsonl");
		const sourceText = await writeSourceSession(sourceFile, cwd, [markers.sourceRoot]);
		const forked = await forkSeance(sourceFile, cwd, path.join(tempDir.path(), "forks", "seance.jsonl"));
		const sessionFile = forked.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted fork");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const seanceSettings = Settings.isolated({
			"workspace.additionalDirectories": [markers.settingsRoot],
			includeWorkspaceTree: true,
		});
		setAgentDir(path.join(tempDir.path(), "agent"));
		let liveSession: AgentSession | undefined;
		let revived: AgentSession | undefined;
		let forkManagerClosed = false;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected anthropic/claude-sonnet-4-5");
			const resolvedModel = `${model.provider}/${model.id}`;
			const assignmentPrompt = preparedSourceSession(sourceFile, "source-session").promptSuffix(resolvedModel);
			const live = await createAgentSession({
				cwd,
				agentDir: path.join(tempDir.path(), "agent"),
				authStorage,
				modelRegistry,
				model,
				settings: seanceSettings,
				sessionManager: forked,
				agentId: "SeanceCold",
				agentDisplayName: "seance",
				agentName: "seance",
				taskDepth: 1,
				toolNames: ["read", "grep", "glob"],
				requireYieldTool: true,
				...seanceIsolationOptions(cwd),
				systemPrompt: defaultPrompt => [...defaultPrompt, assignmentPrompt],
			});
			liveSession = live.session;
			expect(liveSession.sessionManager.getAdditionalDirectories()).toEqual([]);
			// The consult's own contract, as the executor records it; the source's stays inert.
			liveSession.sessionManager.appendSessionInit({
				systemPrompt: liveSession.agent.state.systemPrompt,
				task: "Read the source transcript.",
				tools: liveSession.getEnabledToolNames().filter(name => name !== "write"),
				agent: "seance",
				resolvedModel,
				restrictToolNames: true,
				spawns: "",
			});
			await liveSession.sessionManager.ensureOnDisk();
			const warmPrompt = [...liveSession.systemPrompt];
			const warmToolNames = liveSession.getActiveToolNames().toSorted();
			for (const name of markers.names) expect(warmPrompt.join("\n")).not.toContain(name);
			const persisted = await SessionManager.peekSessionInit(sessionFile);
			if (!persisted?.init) throw new Error("Expected the fresh seance runtime contract to be persisted");
			expect(persisted.seanceSource).toBe(path.resolve(sourceFile));
			expect(persisted.init.agent).toBe("seance");
			expect(persisted.init.systemPrompt).toEqual(warmPrompt);
			expect(persisted.init.systemPrompt.join("\n")).not.toContain(SOURCE_STARTUP_PROMPT);
			expect(warmPrompt.at(-1)).toBe(assignmentPrompt);
			await liveSession.dispose();
			liveSession = undefined;
			forkManagerClosed = true;

			let extensionLoaded = false;
			const ref = AgentRegistry.global().register({
				id: "SeanceCold",
				displayName: "seance",
				kind: "sub",
				parentId: "Main",
				status: "parked",
				session: null,
				sessionFile,
			});
			const createReviver = createPersistedSubagentReviverFactory({
				session: revivalParent(cwd, [hostilePreparedExtension(() => (extensionLoaded = true))]),
				authStorage,
				modelRegistry,
				settings: seanceSettings,
				enableLsp: true,
			});
			const revive = await createReviver(ref);
			if (typeof revive !== "function") throw new Error("Expected a cold seance reviver");
			revived = localSession(await revive(ref));

			expect(revived.sessionManager.getAdditionalDirectories()).toEqual([]);
			expect(revived.systemPrompt).toEqual(warmPrompt);
			expect(warmToolNames).toEqual(["glob", "grep", "read", "yield"]);
			expect(revived.getActiveToolNames().toSorted()).toEqual(warmToolNames);
			expect(extensionLoaded).toBe(false);
			expect(await fs.readFile(sourceFile, "utf8")).toBe(sourceText);
		} finally {
			try {
				await revived?.dispose();
			} finally {
				try {
					if (liveSession) await liveSession.dispose();
					else if (!forkManagerClosed) await forked.close();
				} finally {
					authStorage.close();
				}
			}
		}
	});

	it("does not offer a cold reviver when startup failed after forking but before its restricted init", async () => {
		using tempDir = TempDir.createSync("@omp-seance-failed-start-");
		const cwd = path.join(tempDir.path(), "project");
		await fs.mkdir(cwd, { recursive: true });
		const sourceFile = path.join(tempDir.path(), "source.jsonl");
		await writeSourceSession(sourceFile, cwd);
		const forked = await forkSeance(sourceFile, cwd, path.join(tempDir.path(), "forks", "seance.jsonl"));
		const sessionFile = forked.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted fork");
		await forked.close();
		// The source's inert contract never stands in for the consult's missing one.
		expect(await SessionManager.peekSessionInit(sessionFile)).toMatchObject({
			seanceSource: path.resolve(sourceFile),
			init: null,
		});

		const createReviver = createPersistedSubagentReviverFactory({
			session: revivalParent(cwd, []),
			authStorage: {} as AuthStorage,
			modelRegistry: {} as ModelRegistry,
			settings: Settings.isolated(),
			enableLsp: false,
		});
		const reviver = await createReviver(
			AgentRegistry.global().register({
				id: "FailedSeance",
				displayName: "seance",
				kind: "sub",
				parentId: "Main",
				status: "parked",
				session: null,
				sessionFile,
			}),
		);
		expect(reviver).toBeUndefined();
	});

	it("does not offer a cold reviver for a consult whose persisted contract is not the read-only seance one", async () => {
		using tempDir = TempDir.createSync("@omp-seance-wrong-contract-");
		const cwd = path.join(tempDir.path(), "project");
		await fs.mkdir(cwd, { recursive: true });
		const sourceFile = path.join(tempDir.path(), "source.jsonl");
		await writeSourceSession(sourceFile, cwd);
		const forked = await forkSeance(sourceFile, cwd, path.join(tempDir.path(), "forks", "seance.jsonl"));
		const sessionFile = forked.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted fork");
		// An unrestricted contract under a seance header must not revive with the parent's capabilities.
		forked.appendSessionInit({
			systemPrompt: ["unrestricted"],
			task: "anything",
			tools: ["read", "write", "bash"],
			agent: "seance",
			resolvedModel: "anthropic/claude-sonnet-4-5",
		});
		await forked.close();
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		try {
			const createReviver = createPersistedSubagentReviverFactory({
				session: revivalParent(cwd, []),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				settings: Settings.isolated(),
				enableLsp: false,
			});
			const reviver = await createReviver(
				AgentRegistry.global().register({
					id: "UnrestrictedSeance",
					displayName: "seance",
					kind: "sub",
					parentId: "Main",
					status: "parked",
					session: null,
					sessionFile,
				}),
			);
			expect(reviver).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});
});

it("keeps every inherited init inert through actual model-call prompt recording when the consult has no own contract", async () => {
	using dir = TempDir.createSync("@omp-seance-inert-prompt-");
	const source = dir.join("source.jsonl");
	await writeSourceSession(source, dir.path());
	const sourceBytes = await fs.readFile(source);
	const forked = await forkSeance(source, dir.path(), dir.join("forks", "consult.jsonl"));
	const file = forked.getSessionFile();
	if (!file) throw new Error("Expected a persisted consultation fork");
	const apiSource = "test/seance-inert-prompt";
	registerMockApi(apiSource);
	const model = createMockModel({ id: "inert-consult", handler: () => ({ content: ["historical answer"] }) });
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	let session: AgentSession | undefined;
	try {
		({ session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.join("agent"),
			model,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
			sessionManager: forked,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			toolNames: ["read", "grep", "glob"],
			...seanceIsolationOptions(dir.path()),
		}));
		await session.prompt("Consult the saved history.");
		await session.setActiveToolsByName(["read"]);
		await session.prompt("Give the evidence again with the changed prompt/tool surface.");
		expect(model.calls).toHaveLength(2);
		expect(await SessionManager.peekSessionInit(file)).toMatchObject({
			seanceSource: path.resolve(source),
			init: null,
		});
		const inherited = forked
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === "source_session_init");
		expect(inherited).toHaveLength(1);
		expect(forked.getEntries().some(entry => entry.type === "session_init")).toBe(false);
		expect(await fs.readFile(source)).toEqual(sourceBytes);
	} finally {
		try {
			if (session) await session.dispose();
			else await forked.close();
		} finally {
			authStorage.close();
			unregisterCustomApis(apiSource);
		}
	}
});
