import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as sessionAdvisors from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditStore, hashlineFileHash } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const ADVISOR_MODEL = "anthropic/claude-sonnet-4-5";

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

	/** Creates a session, keeping the advisor tool factory the sdk handed it. */
	async function createSessionWithAdvisorTools(): Promise<{
		created: AgentSession;
		advisorTools: sessionAdvisors.AdvisorToolFactory;
	}> {
		const RealSessionAdvisors = sessionAdvisors.SessionAdvisors;
		let advisorTools: sessionAdvisors.AdvisorToolFactory | undefined;
		const advisorsSpy = spyOn(sessionAdvisors, "SessionAdvisors").mockImplementation(function (
			host: sessionAdvisors.SessionAdvisorsHost,
			options: sessionAdvisors.SessionAdvisorsOptions,
		) {
			advisorTools = options.tools;
			return new RealSessionAdvisors(host, options);
		} as never);
		let created: AgentSession;
		try {
			created = await createSession();
		} finally {
			advisorsSpy.mockRestore();
		}
		if (!advisorTools) throw new Error("Expected the sdk to hand the session an advisor tool factory");
		return { created, advisorTools };
	}

	/** The tool session the live advisor's `read` runs against. */
	function advisorToolSession(target: AgentSession): ToolSession {
		const read = target.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
		if (!read) throw new Error("Expected a live advisor holding read");
		return Reflect.get(read, "session");
	}

	/** Starts the session's default advisor and returns the tool session its `read` runs against. */
	function startAdvisor(target: AgentSession): ToolSession {
		target.settings.setModelRole("advisor", ADVISOR_MODEL);
		expect(target.setAdvisorEnabled(true)).toBe(true);
		return advisorToolSession(target);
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

		// /new fired the session-change callbacks: the tool session starts a fresh
		// conversation state, so the stale tag can't be presented as "issued in
		// this session".
		expect(getEditStore(toolSession).byHashText("/tmp/omp-13370/a.rs", tag)).toBeNull();
		// The replaced state's store is emptied too, or it keeps its snapshots
		// until a collection its small JS wrapper never triggers.
		expect(toolStore.headText("/tmp/omp-13370/a.rs")).toBeNull();
		// Closed, not just emptied: a tool call in flight at /new that records into
		// the replaced store afterwards leaves nothing there either.
		toolStore.recordSnapshot("/tmp/omp-13370/a.rs", "recorded late\n", undefined);
		expect(toolStore.headText("/tmp/omp-13370/a.rs")).toBeNull();
	});

	it("empties an advisor's replaced edit store on /new", async () => {
		session = await createSession();
		const file = path.join(tempDir.path(), "a.rs");
		const advisorStore = getEditStore(startAdvisor(session));
		advisorStore.recordSnapshot(file, "read by the advisor\n", undefined);
		expect(advisorStore.headText(file)).toBe("read by the advisor\n");

		await session.newSession();

		// The advisor starts the new conversation on a fresh tool state; the one
		// it drops would otherwise keep its snapshots until a collection its small
		// JS wrapper never triggers.
		expect(advisorStore.headText(file)).toBeNull();
		advisorStore.recordSnapshot(file, "recorded late\n", undefined);
		expect(advisorStore.headText(file)).toBeNull();
	});

	it("an advisor rebuild empties the old advisor's edit store and drops its tool session", async () => {
		const { created, advisorTools } = await createSessionWithAdvisorTools();
		session = created;
		const liveToolSessions = advisorTools.liveToolSessions;
		if (!liveToolSessions) throw new Error("Expected the sdk's factory to report its live tool sessions");
		const file = path.join(tempDir.path(), "a.rs");
		const oldToolSession = startAdvisor(session);
		const oldStore = getEditStore(oldToolSession);
		oldStore.recordSnapshot(file, "read by the old advisor\n", undefined);
		expect(liveToolSessions.has(oldToolSession)).toBe(true);

		// A WATCHDOG.yml edit rebuilds the roster, as do role changes, context
		// reloads and toggles: every old advisor is torn down.
		session.applyAdvisorConfigs([{ name: "reviewer", model: ADVISOR_MODEL }], undefined);

		const newToolSession = advisorToolSession(session);
		expect(newToolSession).not.toBe(oldToolSession);
		expect(oldStore.headText(file)).toBeNull();
		// Only live advisors stay in the set dispose empties: one kept after its
		// advisor is gone would hold that advisor's tool state until dispose.
		expect(liveToolSessions.has(oldToolSession)).toBe(false);
		expect(liveToolSessions.has(newToolSession)).toBe(true);
		expect(liveToolSessions.size).toBe(1);
	});

	it("a torn-down advisor's edit store keeps nothing its aborted call records later", async () => {
		session = await createSession();
		const file = path.join(tempDir.path(), "a.rs");
		const oldToolSession = startAdvisor(session);

		session.applyAdvisorConfigs([{ name: "reviewer", model: ADVISOR_MODEL }], undefined);

		// The rebuild aborted the old advisor's turn; a read it still had in flight
		// records through its own tool session into the store the teardown released.
		const late = "read by the aborted advisor\n";
		const lateStore = getEditStore(oldToolSession);
		expect(lateStore.recordSnapshot(file, late, undefined)).toBe(hashlineFileHash(late));
		expect(lateStore.headText(file)).toBeNull();
	});

	it("a rebuilt advisor's read keeps its snapshot", async () => {
		session = await createSession();
		const file = path.join(tempDir.path(), "a.rs");
		await Bun.write(file, "read by the rebuilt advisor\n");
		startAdvisor(session);

		session.applyAdvisorConfigs([{ name: "reviewer", model: ADVISOR_MODEL }], undefined);

		// Releasing the torn-down advisor leaves the store the rebuilt one writes to open.
		const read = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
		if (!read) throw new Error("Expected the rebuilt advisor holding read");
		await read.execute("rebuilt-advisor-read", { path: file });
		expect(getEditStore(advisorToolSession(session)).headText(file)).toBe("read by the rebuilt advisor\n");
	});

	it("dispose clears a session's edit stores", async () => {
		// Regression: a parked subagent's disposed session keeps both edit stores
		// full — up to 64 MiB of native snapshots each — until a garbage
		// collection that their small JS wrappers never trigger.
		const { created, advisorTools } = await createSessionWithAdvisorTools();
		session = created;
		const file = path.join(tempDir.path(), "a.rs");
		// The read tool snapshots into the tool session's store, and so do `@file`
		// mentions in an sdk-built session; a session built without a tool
		// session keeps its mentions in its own.
		const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
		const toolStore = getEditStore(toolSession);
		const sessionStore = (session.editStore ??= new EditStore());
		// Each advisor reads through a tool session of its own.
		const advisorStore = getEditStore(startAdvisor(session));
		expect(advisorStore).not.toBe(toolStore);
		// A slate no advisor runtime tore down (a roster build that failed after
		// `create`) is emptied by dispose itself.
		const strayRead = advisorTools.create(new Set(["read"])).tools.find(tool => tool.name === "read");
		const strayStore = getEditStore(Reflect.get(strayRead ?? {}, "session"));
		toolStore.recordSnapshot(file, "read through the tool\n", undefined);
		sessionStore.recordSnapshot(file, "mentioned in a prompt\n", undefined);
		advisorStore.recordSnapshot(file, "read by an advisor\n", undefined);
		strayStore.recordSnapshot(file, "read through a stray slate\n", undefined);
		expect(toolStore.headText(file)).toBe("read through the tool\n");
		expect(sessionStore.headText(file)).toBe("mentioned in a prompt\n");
		expect(advisorStore.headText(file)).toBe("read by an advisor\n");
		expect(strayStore.headText(file)).toBe("read through a stray slate\n");

		await session.dispose();

		expect(toolStore.headText(file)).toBeNull();
		expect(sessionStore.headText(file)).toBeNull();
		expect(advisorStore.headText(file)).toBeNull();
		expect(strayStore.headText(file)).toBeNull();
	}, 30_000);

	it("a store released at dispose keeps nothing a late tool call records", async () => {
		session = await createSession();
		const file = path.join(tempDir.path(), "a.rs");
		const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
		const toolStore = getEditStore(toolSession);
		const sessionStore = (session.editStore ??= new EditStore());
		const advisorStore = getEditStore(startAdvisor(session));

		await session.dispose();

		// A tool call in flight at dispose (an advisor's, aborted at teardown)
		// records after the release. A released store keeps none of it, or that
		// snapshot would wait for a collection its small JS wrapper never triggers.
		for (const store of [toolStore, sessionStore, advisorStore]) {
			store.recordSnapshot(file, "recorded by a late call\n", undefined);
			expect(store.headText(file)).toBeNull();
		}
	}, 30_000);

	it("a late tool call after dispose finds a closed store where none was created before", async () => {
		const created = await createSession();
		session = created;
		const file = path.join(tempDir.path(), "a.rs");
		await Bun.write(file, "on disk\n");
		const toolSession: ToolSession = Reflect.get(created.getToolByName("read") ?? {}, "session");
		const advisorSession = startAdvisor(created);
		// Nothing recorded yet: none of the three stores exists.
		expect(toolSession.state?.editStore).toBeUndefined();
		expect(created.editStore).toBeUndefined();
		expect(advisorSession.state?.editStore).toBeUndefined();

		await created.dispose();

		// The getters a late call goes through must not make a fresh open store
		// that keeps its snapshot. The tag comes back all the same; a late read of
		// the file gets none.
		const late = "recorded by a late call\n";
		const toolStore = getEditStore(toolSession);
		const sessionStore = (created.editStore ??= new EditStore());
		const advisorStore = getEditStore(advisorSession);
		for (const store of [toolStore, sessionStore, advisorStore]) {
			expect(store.recordSnapshot(file, late, undefined)).toBe(hashlineFileHash(late));
			// One assertion, so a failure shows both results.
			expect({ head: store.headText(file), fileTag: store.recordSnapshotFile(file) }).toEqual({
				head: null,
				fileTag: null,
			});
		}
	}, 30_000);
});
