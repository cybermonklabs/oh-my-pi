import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditStore } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("sdk edit-store session reset", () => {
	let authStorage: AuthStorage;
	let tempDir: TempDir;
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		try {
			await tempDir.remove();
		} catch {}
	});

	async function createSession(): Promise<AgentSession> {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		tempDir = TempDir.createSync("@omp-edit-store-reset-");
		const settings = Settings.isolated({
			"async.enabled": false,
			"browser.enabled": false,
			"computer.enabled": false,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("default", `${bundled.provider}/${bundled.id}`);
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			agentRegistry: new AgentRegistry(),
			authStorage,
			modelRegistry,
			settings,
			model: bundled,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: tempDir.path(),
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		return result.session;
	}

	it("clears the tool-side hashline store on /new so stale tags stop resolving (#13370)", async () => {
		session = await createSession();

		// Record a tag exactly the way the read tool does: through the TOOL
		// session's store (the sdk-built host context), not the AgentSession's
		// own lazy field.
		const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
		const toolStore = getEditStore(toolSession);
		const tag = toolStore.recordSnapshot("/tmp/omp-13370/a.rs", "alpha\nbeta\n", undefined);
		expect(tag).toBeDefined();
		expect(toolStore.byHashText("/tmp/omp-13370/a.rs", tag)).toBe("alpha\nbeta\n");

		await session.newSession();

		// /new fired the session-change callbacks: the tool-side store is empty,
		// so the stale tag can't be presented as "issued in this session".
		expect(toolStore.byHashText("/tmp/omp-13370/a.rs", tag)).toBeNull();
	});

	it("dispose clears a session's edit stores", async () => {
		// Regression: a parked subagent's disposed session keeps both edit stores
		// full — up to 64 MiB of native snapshots each — until a garbage
		// collection that their small JS wrappers never trigger.
		session = await createSession();
		const file = path.join(tempDir.path(), "a.rs");
		// The read tool snapshots into the tool session's store; `@file`
		// mentions snapshot into the AgentSession's own.
		const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
		const toolStore = getEditStore(toolSession);
		const sessionStore = getEditStore(session);
		toolStore.recordSnapshot(file, "read through the tool\n", undefined);
		sessionStore.recordSnapshot(file, "mentioned in a prompt\n", undefined);
		expect(toolStore.headText(file)).toBe("read through the tool\n");
		expect(sessionStore.headText(file)).toBe("mentioned in a prompt\n");

		await session.dispose();

		expect(toolStore.headText(file)).toBeNull();
		expect(sessionStore.headText(file)).toBeNull();
	}, 30_000);

	it("a released store drops a late write", async () => {
		// An in-flight tool call (an advisor's, aborted at teardown) can still
		// record after dispose released the stores; a released store keeps
		// nothing, or the snapshot waits for that same collection.
		session = await createSession();
		const file = path.join(tempDir.path(), "a.rs");
		const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
		const toolStore = getEditStore(toolSession);
		const sessionStore = getEditStore(session);

		await session.dispose();

		toolStore.recordSnapshot(file, "read after dispose\n", undefined);
		sessionStore.recordSnapshot(file, "mentioned after dispose\n", undefined);
		expect(toolStore.headText(file)).toBeNull();
		expect(sessionStore.headText(file)).toBeNull();
	}, 30_000);

	it("a late write to a store first used after dispose stores nothing", async () => {
		session = await createSession();
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const file = path.join(tempDir.path(), "a.rs");
		const diskFile = path.join(tempDir.path(), "b.rs");
		await Bun.write(diskFile, "on disk\n");
		const expectedTag = new EditStore().recordSnapshot(file, "first read after dispose\n", undefined);
		const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
		const advisorRead = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
		if (!advisorRead) throw new Error("Expected the advisor's read tool");
		const advisorToolSession: ToolSession = Reflect.get(advisorRead, "session");
		expect(advisorToolSession.getAgentId?.()).toBe("advisor");
		// No tool ran, so no owner has a store yet.
		expect(toolSession.editStore).toBeUndefined();
		expect(session.editStore).toBeUndefined();
		expect(advisorToolSession.editStore).toBeUndefined();

		await session.dispose();

		for (const owner of [toolSession, session, advisorToolSession]) {
			// What a tool call still in flight does: it reaches the store through
			// the released owner, reads a file, and records text it already holds.
			const store = getEditStore(owner);
			expect(store.recordSnapshotFile(diskFile)).toBeNull();
			expect(store.recordSnapshot(file, "first read after dispose\n", undefined)).toBe(expectedTag);
			expect(store.headText(file)).toBeNull();
			expect(store.headText(diskFile)).toBeNull();
		}
	}, 30_000);

	it("dispose releases the advisor's edit store", async () => {
		session = await createSession();
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisorRead = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
		if (!advisorRead) throw new Error("Expected the advisor's read tool");
		// The advisor's tools snapshot into their own tool session's store.
		const advisorToolSession: ToolSession = Reflect.get(advisorRead, "session");
		expect(advisorToolSession.getAgentId?.()).toBe("advisor");
		const advisorStore = getEditStore(advisorToolSession);
		const file = path.join(tempDir.path(), "a.rs");
		advisorStore.recordSnapshot(file, "read by the advisor\n", undefined);
		expect(advisorStore.headText(file)).toBe("read by the advisor\n");

		await session.dispose();

		expect(advisorStore.headText(file)).toBeNull();
		advisorStore.recordSnapshot(file, "read by the advisor after dispose\n", undefined);
		expect(advisorStore.headText(file)).toBeNull();
	}, 30_000);

	it("an advisor runtime rebuild keeps the advisors' edit store open", async () => {
		// Only dispose closes it: rebuilt advisors run the same tools on the same
		// tool session, so a store closed when a runtime stops would drop their reads.
		session = await createSession();
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		const advisorRead = advisor?.state.tools.find(tool => tool.name === "read");
		if (!advisorRead) throw new Error("Expected the advisor's read tool");
		const advisorToolSession: ToolSession = Reflect.get(advisorRead, "session");
		const file = path.join(tempDir.path(), "a.rs");
		getEditStore(advisorToolSession).recordSnapshot(file, "read before the rebuild\n", undefined);

		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);

		const rebuilt = session.getAdvisorAgent();
		expect(rebuilt).toBeDefined();
		expect(rebuilt).not.toBe(advisor);
		const rebuiltRead = rebuilt?.state.tools.find(tool => tool.name === "read");
		if (!rebuiltRead) throw new Error("Expected the rebuilt advisor's read tool");
		const rebuiltToolSession: ToolSession = Reflect.get(rebuiltRead, "session");
		const rebuiltStore = getEditStore(rebuiltToolSession);
		expect(rebuiltStore.headText(file)).toBe("read before the rebuild\n");
		rebuiltStore.recordSnapshot(file, "read after the rebuild\n", undefined);
		expect(rebuiltStore.headText(file)).toBe("read after the rebuild\n");
	}, 30_000);
});
