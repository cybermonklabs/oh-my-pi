import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

/** The tool session a tool runs against: the sdk-built host context, not the AgentSession's own lazy field. */
const toolSessionOf = (session: AgentSession): ToolSession =>
	Reflect.get(session.getToolByName("read") ?? {}, "session");

// A tool or subagent run hands the tool session cleanup that must run when the session ends: an artifacts dir's
// registration, a controller to close. One cleanup that throws must not cost the others theirs.
describe("an SDK session's dispose callbacks", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function start(): Promise<AgentSession> {
		const tempDir = TempDir.createSync("@omp-sdk-dispose-callbacks-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in this test"));
		cleanups.push(
			() => tempDir.removeSync(),
			() => authStorage.close(),
			() => fetchSpy.mockRestore(),
		);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		cleanups.push(() => session.dispose());
		return session;
	}

	it.each([
		["an error", new Error("cleanup failed")],
		["a value with no prototype, which `String()` cannot convert", Object.create(null)],
	])("run the rest when one of them throws %s", async (_name, thrown) => {
		const session = await start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => calls.push("before the failure"));
		toolSession.registerDisposeCallback?.(() => {
			throw thrown;
		});
		toolSession.registerDisposeCallback?.(() => calls.push("after the failure"));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(calls).toEqual(["before the failure", "after the failure"]);
	});
});
