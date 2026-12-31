import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";

/** A value project A's `.omp/secrets.yml` names: the project the child was spawned in and runs in. */
const SECRET_A = "fixture-secret-alpha-4f81c2d9";
/** A value project B's `.omp/secrets.yml` names: the project the root session moved to while the child was parked. */
const SECRET_B = "fixture-secret-bravo-93e07a1b";

const tempDirs: TempDir[] = [];
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	MCPManager.resetForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function makeTempDir(): string {
	const dir = TempDir.createSync("pi-revive-secrets-");
	tempDirs.push(dir);
	return dir.path();
}

function writeProjectSecret(dir: string, ...values: string[]): void {
	fs.mkdirSync(path.join(dir, ".omp"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, ".omp", "secrets.yml"),
		values.map(value => `- type: plain\n  content: ${value}\n`).join(""),
	);
}

async function persistChild(cwd: string): Promise<string> {
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	manager.appendSessionInit({ systemPrompt: ["persisted prompt"], task: "persisted task", tools: ["read", "yield"] });
	manager.appendMessage({ ...createAssistantMessage("persisted"), model: "claude-sonnet-4-5" });
	await manager.close();
	return sessionFile;
}

/** Cold-revives a child persisted in `childCwd` for a root session whose cwd is `rootCwd`. */
async function coldRevive(childCwd: string, rootCwd: string): Promise<AgentSession> {
	const sessionFile = await persistChild(childCwd);
	const ref: AgentRef = AgentRegistry.global().register({
		id: "parked-child",
		displayName: "parked-child",
		kind: "sub",
		parentId: "Main",
		status: "parked",
		session: null,
		sessionFile,
	});
	const authStorage = await AuthStorage.create(path.join(rootCwd, "auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(rootCwd, "models.yml"));
	const root = {
		sessionManager: {
			getCwd: () => rootCwd,
			getArtifactManager: () => undefined,
			getSessionId: () => "root-session",
			getStorage: () => new FileSessionStorage(),
			keptCwd: false,
		},
		sessionFile: path.join(rootCwd, "parent.jsonl"),
		get effectiveExtensionRoots() {
			return { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };
		},
		preparedExtensions: undefined,
		allowRestrictedExtensionTools: false,
		getSessionAgents: () => [],
	} as unknown as AgentSession;
	const factory = createPersistedSubagentReviverFactory({
		session: root,
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "secrets.enabled": "on" }),
		enableLsp: false,
	});
	const reviver = await factory(ref);
	if (typeof reviver !== "function") throw new Error(`Expected a persisted reviver, got ${JSON.stringify(reviver)}`);
	const session = localSession(await reviver(ref));
	cleanups.unshift(() => session.dispose());
	return session;
}

describe("cold revive of a child after its root moved to another project", () => {
	it("masks the values of the project the root moved to, beside the child's own", async () => {
		const projectA = makeTempDir();
		const projectB = makeTempDir();
		writeProjectSecret(projectA, SECRET_A);
		writeProjectSecret(projectB, SECRET_B);
		const session = await coldRevive(projectA, projectB);
		// The revived child runs in its own project, A, on the root's (B's) live inputs.
		expect(session.sessionManager.getCwd()).toBe(projectA);
		const masked = (value: string) => session.obfuscator?.obfuscate(`token ${value}`) ?? `token ${value}`;
		// Control: the mask is live and holds A's project secret.
		expect(masked(SECRET_A)).not.toContain(SECRET_A);
		// The root's project secret must not go to the provider in clear.
		expect(masked(SECRET_B)).not.toContain(SECRET_B);
	}, 60_000);

	it("control: the same check passes when the value is in the child's own project file", async () => {
		const projectA = makeTempDir();
		const projectB = makeTempDir();
		writeProjectSecret(projectA, SECRET_A, SECRET_B);
		const session = await coldRevive(projectA, projectB);
		const masked = (value: string) => session.obfuscator?.obfuscate(`token ${value}`) ?? `token ${value}`;
		expect(masked(SECRET_A)).not.toContain(SECRET_A);
		expect(masked(SECRET_B)).not.toContain(SECRET_B);
	}, 60_000);
});
