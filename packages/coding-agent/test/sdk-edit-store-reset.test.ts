import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditStore, hashlineFileHash } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mintCommitPointWriter } from "@oh-my-pi/pi-coding-agent/config/selection-settings";

/** Model roles and the default effort take a selection settings writer: the session commit point's (INFRA-3570). */
const selectionWriter = mintCommitPointWriter();

const ADVISOR_MODEL = "anthropic/claude-sonnet-4-5";

describe("sdk edit-store session reset", () => {
	/** Releases of what the running test acquired, each recorded the moment it is acquired. */
	let releases: Array<() => void | Promise<void>> = [];
	/** Transcript close failures a test injects: the dispose release takes them as the expected outcome. */
	const injectedCloseFailures = new WeakSet<object>();

	afterEach(async () => {
		// Newest first, each on its own: one that throws skips none of the rest.
		const pending = releases.reverse();
		releases = [];
		const failures: unknown[] = [];
		for (const release of pending) {
			try {
				await release();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0) throw new AggregateError(failures, "Releasing what the test acquired failed");
	}, 60_000);

	/** Creates a session in a directory of its own, recording for release each thing it acquires. */
	async function createSession(): Promise<{ session: AgentSession; dir: string }> {
		const authStorage = createInMemoryAuthStorage();
		releases.push(() => authStorage.close());
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		const tempDir = TempDir.createSync("@omp-edit-store-reset-");
		releases.push(() => tempDir.remove());
		const dir = tempDir.path();
		const settings = Settings.isolated({
			"async.enabled": false,
			"browser.enabled": false,
			"computer.enabled": false,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("default", `${bundled.provider}/${bundled.id}`);
		// The session closes its manager at dispose; this release covers a session that was never made.
		const sessionManager = SessionManager.create(dir, dir);
		releases.push(() => sessionManager.close());
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			sessionManager,
			agentRegistry: new AgentRegistry(),
			authStorage,
			modelRegistry,
			settings,
			model: bundled,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: dir,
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
		releases.push(() =>
			session.dispose().catch(error => {
				if (!injectedCloseFailures.has(error)) throw error;
			}),
		);
		return { session, dir };
	}

	/** The tool session the live advisor's `read` runs against. */
	function advisorToolSession(target: AgentSession): ToolSession {
		const read = target.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
		if (!read) throw new Error("Expected a live advisor holding read");
		return Reflect.get(read, "session");
	}

	/** Starts the session's default advisor and returns the tool session its `read` runs against. */
	function startAdvisor(target: AgentSession): ToolSession {
		target.settings.setModelRole(selectionWriter, "advisor", ADVISOR_MODEL);
		expect(target.setAdvisorEnabled(true)).toBe(true);
		return advisorToolSession(target);
	}

	it("clears the tool-side hashline store on /new so stale tags stop resolving (#13370)", async () => {
		const { session } = await createSession();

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
	}, 30_000);

	it("a rebuilt advisor's read keeps its snapshot", async () => {
		const { session, dir } = await createSession();
		const file = path.join(dir, "a.rs");
		await Bun.write(file, "read by the rebuilt advisor\n");
		const oldToolSession = startAdvisor(session);
		const oldAdvisor = session.getAdvisorAgent();
		getEditStore(oldToolSession).recordSnapshot(file, "read before the rebuild\n", undefined);

		expect(session.applyAdvisorConfigs([{ name: "reviewer", model: ADVISOR_MODEL }], undefined)).toBe(1);

		// Every rebuilt advisor runtime runs its tools against the one advisor tool
		// session the session built, so the rebuild must leave that session's store
		// open, and keep what it holds: closing or clearing it when a runtime stops
		// would drop the advisors' reads.
		expect(session.getAdvisorAgent()).not.toBe(oldAdvisor);
		expect(advisorToolSession(session)).toBe(oldToolSession);
		expect(getEditStore(oldToolSession).headText(file)).toBe("read before the rebuild\n");
		const read = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");
		if (!read) throw new Error("Expected the rebuilt advisor holding read");
		await read.execute("rebuilt-advisor-read", { path: file });
		expect(getEditStore(advisorToolSession(session)).headText(file)).toBe("read by the rebuilt advisor\n");
	}, 30_000);

	it("dispose clears and closes a session's edit stores", async () => {
		// Regression: a parked subagent's disposed session keeps its edit stores
		// full, up to 64 MiB of native snapshots each, until a garbage collection
		// their small JS wrappers never trigger, and a tool call still in flight
		// at dispose fills them again. The read tool snapshots into the tool
		// session's store, and so do `@file` mentions in an sdk-built session; a
		// session built without a tool session keeps its mentions in its own.
		// The advisors' tools snapshot into the one advisor tool session the
		// session built, which lives until dispose. Each store either holds a
		// snapshot at dispose, or no call made it yet, and then the store a late
		// call's getter finds must not be an open one.
		const late = "recorded by a late call\n";
		const seen: Record<string, Record<string, string | null>> = {};
		for (const recordedBeforeDispose of [true, false]) {
			const { session, dir } = await createSession();
			const file = path.join(dir, "a.rs");
			await Bun.write(file, "on disk\n");
			const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
			const advisorTools = startAdvisor(session);
			expect(advisorTools).not.toBe(toolSession);
			const stores: Array<[string, () => EditStore]> = [
				["tool session's store", () => getEditStore(toolSession)],
				["advisor tool session's store", () => getEditStore(advisorTools)],
				["session's own store", () => (session.editStore ??= new EditStore())],
			];
			if (recordedBeforeDispose) {
				for (const [, store] of stores) {
					store().recordSnapshot(file, "recorded before dispose\n", undefined);
					expect(store().headText(file)).toBe("recorded before dispose\n");
				}
			} else {
				expect(toolSession.editStore).toBeUndefined();
				expect(advisorTools.editStore).toBeUndefined();
				expect(session.editStore).toBeUndefined();
			}

			await session.dispose();

			for (const [name, store] of stores) {
				const released = store();
				const row: Record<string, string | null> = {};
				if (recordedBeforeDispose) row.keptAtDispose = released.headText(file);
				row.lateTag = released.recordSnapshot(file, late, undefined);
				row.keptLate = released.headText(file);
				row.lateFileTag = released.recordSnapshotFile(file);
				seen[`${name}, ${recordedBeforeDispose ? "recorded before dispose" : "not made before dispose"}`] = row;
			}
		}
		// A late call still gets its tag back; the store keeps neither its snapshot
		// nor a late read of the file. One assertion, so a failure shows every row.
		const closed = { lateTag: hashlineFileHash(late), keptLate: null, lateFileTag: null };
		expect(seen).toEqual({
			"tool session's store, recorded before dispose": { keptAtDispose: null, ...closed },
			"advisor tool session's store, recorded before dispose": { keptAtDispose: null, ...closed },
			"session's own store, recorded before dispose": { keptAtDispose: null, ...closed },
			"tool session's store, not made before dispose": closed,
			"advisor tool session's store, not made before dispose": closed,
			"session's own store, not made before dispose": closed,
		});
	}, 60_000);

	it("dispose closes a session's edit stores when its transcript close fails", async () => {
		// A close that fails still ends the session. A caller that stays open after it (the
		// interactive mode, whose user may still `/export` or `/dump` the session) keeps the
		// transcript; the edit snapshots are no part of it, so they go on that path too.
		const late = "recorded by a late call\n";
		const seen: Record<string, Record<string, string | null>> = {};
		for (const keepTranscriptAfterFailedClose of [false, true]) {
			const { session, dir } = await createSession();
			const file = path.join(dir, "a.rs");
			const toolSession: ToolSession = Reflect.get(session.getToolByName("read") ?? {}, "session");
			const advisorTools = startAdvisor(session);
			expect(advisorTools).not.toBe(toolSession);
			const stores: Array<[string, () => EditStore]> = [
				["tool session's store", () => getEditStore(toolSession)],
				["advisor tool session's store", () => getEditStore(advisorTools)],
				["session's own store", () => (session.editStore ??= new EditStore())],
			];
			for (const [, store] of stores) store().recordSnapshot(file, "recorded before dispose\n", undefined);
			const failure = new Error("injected transcript close failure");
			injectedCloseFailures.add(failure);
			const close = vi.spyOn(session.sessionManager, "close").mockRejectedValue(failure);
			try {
				await expect(session.dispose({ keepTranscriptAfterFailedClose })).rejects.toBe(failure);
			} finally {
				close.mockRestore();
			}
			expect(session.isDisposed).toBe(true);

			for (const [name, store] of stores) {
				const released = store();
				const keptAtDispose = released.headText(file);
				released.recordSnapshot(file, late, undefined);
				seen[`${name}, transcript ${keepTranscriptAfterFailedClose ? "kept" : "dropped"}`] = {
					keptAtDispose,
					keptLate: released.headText(file),
				};
			}
		}
		// One assertion, so a failure shows every row.
		const closed = { keptAtDispose: null, keptLate: null };
		expect(seen).toEqual({
			"tool session's store, transcript dropped": closed,
			"advisor tool session's store, transcript dropped": closed,
			"session's own store, transcript dropped": closed,
			"tool session's store, transcript kept": closed,
			"advisor tool session's store, transcript kept": closed,
			"session's own store, transcript kept": closed,
		});
	}, 60_000);
});
