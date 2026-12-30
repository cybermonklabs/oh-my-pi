import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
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
import { EditStore, hashlineFileHash } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const ADVISOR_MODEL = "anthropic/claude-sonnet-4-5";
const ADVISOR_ROSTER = [{ name: "reviewer", model: ADVISOR_MODEL }];

/** The tool session a tool runs against: the sdk-built host context, not the AgentSession's own lazy field. */
const toolSessionOf = (tool: object | undefined): ToolSession => Reflect.get(tool ?? {}, "session");
const advisorRead = (session: AgentSession) =>
	session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");

describe("sdk edit-store session reset", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let releases: Array<() => void | Promise<void>> = [];
	let file: string;
	beforeEach(() => {
<<<<<<< HEAD
		kit = new LeanSessionKit("omp-edit-store-reset-", { keys: ["anthropic"] });
		file = kit.dir.join("a.rs");
||||||| 571236a1085b
		kit = new LeanSessionKit("@omp-edit-store-reset-", { keys: ["anthropic"] });
		file = kit.dir.join("a.rs");
=======
		dir = TempDir.createSync("@omp-edit-store-reset-");
		releases.push(() => dir.remove());
		authStorage = createInMemoryAuthStorage();
		releases.push(() => authStorage.close());
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		file = dir.join("a.rs");
>>>>>>> 899836acd5f0
	});
	afterEach(async () => {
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

	async function createSession(): Promise<AgentSession> {
		const cwd = dir.path();
		const settings = Settings.isolated({
			"edit.mode": "hashline",
			"browser.enabled": false,
			"computer.enabled": false,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("default", ADVISOR_MODEL);
		const sessionManager = SessionManager.create(cwd, cwd);
		// Register before construction: a failed SDK startup returns no session to dispose.
		releases.push(() => sessionManager.close());
		const { session } = await createAgentSession({
			...LEAN_STARTUP,
			cwd,
			agentDir: cwd,
			authStorage,
			modelRegistry,
			sessionManager,
			agentRegistry: new AgentRegistry(),
			settings,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			skipPythonPreflight: undefined,
		});
		releases.push(async () => {
			if (!session.isDisposed) await session.dispose();
		});
		return session;
	}

	/** Starts the session's default advisor and returns the edit store its `read` records into. */
	function startAdvisor(session: AgentSession) {
		session.settings.setModelRole("advisor", ADVISOR_MODEL);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const toolSession = toolSessionOf(advisorRead(session));
		return { toolSession, store: getEditStore(toolSession) };
	}

	/** A closed store hands a late call its tag back but keeps nothing. */
	function expectClosed(store: EditStore) {
		expect(store.headText(file)).toBeNull();
		expect(store.recordSnapshot(file, "recorded late\n", undefined)).toBe(hashlineFileHash("recorded late\n"));
		expect(store.headText(file)).toBeNull();
	}

	/** Records a different snapshot in each store; a store two owners shared would read back only the last one. */
	function expectIndependent(stores: Array<[string, EditStore]>) {
		const recorded = (name: string) => `recorded in the ${name}\n`;
		for (const [name, store] of stores) store.recordSnapshot(file, recorded(name), undefined);
		const kept = Object.fromEntries(stores.map(([name, store]) => [name, store.headText(file)]));
		expect(kept).toEqual(Object.fromEntries(stores.map(([name]) => [name, recorded(name)])));
	}

	it("clears and closes the tool-side and advisor hashline stores on /new so stale tags stop resolving (#13370)", async () => {
		const session = await createSession();
		const toolSession = toolSessionOf(session.getToolByName("read"));
		const toolStore = getEditStore(toolSession);
		const tag = toolStore.recordSnapshot(file, "alpha\nbeta\n", undefined);
		expect(toolStore.byHashText(file, tag)).toBe("alpha\nbeta\n");
		const advisorStore = startAdvisor(session).store;
		advisorStore.recordSnapshot(file, "read by the advisor\n", undefined);
		expect(advisorStore.headText(file)).toBe("read by the advisor\n");

		await session.newSession();

		// The tool session starts a fresh conversation state: the stale tag can't be "issued in this session".
		expect(getEditStore(toolSession).byHashText(file, tag)).toBeNull();
		// The replaced stores are emptied and closed, or they keep snapshots until a collection their small JS wrappers
		// never trigger, and a tool call in flight at /new records into them afterwards.
		expectClosed(toolStore);
		expectClosed(advisorStore);
	}, 30_000);

	it("an advisor rebuild closes the old advisor's edit store and leaves the rebuilt one's open", async () => {
		const session = await createSession();
		await Bun.write(file, "read by the rebuilt advisor\n");
		const old = startAdvisor(session);
		const oldAdvisor = session.getAdvisorAgent();
		old.store.recordSnapshot(file, "read by the old advisor\n", undefined);

		// A WATCHDOG.yml edit rebuilds the roster, as do role changes, context reloads and toggles.
		expect(session.applyAdvisorConfigs(ADVISOR_ROSTER, undefined)).toBe(1);

		expect(session.getAdvisorAgent()).not.toBe(oldAdvisor);
		expect(toolSessionOf(advisorRead(session))).not.toBe(old.toolSession);
		// The rebuild aborted the old advisor's turn; a read still in flight records through its own tool session.
		expectClosed(getEditStore(old.toolSession));
		await advisorRead(session)!.execute("rebuilt-advisor-read", { path: file });
		expect(getEditStore(toolSessionOf(advisorRead(session))).headText(file)).toBe("read by the rebuilt advisor\n");
	}, 30_000);

	it("dispose clears and closes a session's edit stores", async () => {
		// Regression: a parked subagent's disposed session kept its edit stores full (up to 64 MiB of native snapshots
		// each) and a tool call in flight at dispose filled them again. The read tool snapshots into the tool session's
		// store, and so do `@file` mentions in an sdk-built session; one built without a tool session keeps mentions in
		// its own. Each store either holds a snapshot at dispose, or no call made it yet, and then the store a late
		// call's getter finds must not be an open one.
		const late = "recorded by a late call\n";
		const seen: Record<string, Record<string, string | null>> = {};
		for (const recordedBeforeDispose of [true, false]) {
			const session = await createSession();
			await Bun.write(file, "on disk\n");
			const toolSession = toolSessionOf(session.getToolByName("read"));
			session.settings.setModelRole("advisor", ADVISOR_MODEL);
			expect(session.setAdvisorEnabled(true)).toBe(true);
			const advisorSession = toolSessionOf(advisorRead(session));
			expect(advisorSession).not.toBe(toolSession);
			const stores: Array<[string, () => EditStore]> = [
				["tool session's store", () => getEditStore(toolSession)],
				["advisor tool session's store", () => getEditStore(advisorSession)],
				["session's own store", () => (session.editStore ??= new EditStore())],
			];
			if (recordedBeforeDispose) {
				expectIndependent(stores.map(([name, store]): [string, EditStore] => [name, store()]));
			} else {
				expect(toolSession.state?.editStore).toBeUndefined();
				expect(advisorSession.state?.editStore).toBeUndefined();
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
		// One assertion, so a failure shows every row.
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

	it("closes native stores after transcript-close failure with either transcript-retention policy", async () => {
		const seen: Record<string, { kept: string | null; keptLate: string | null }> = {};
		for (const keepTranscriptAfterFailedClose of [false, true]) {
			const session = await createSession();
			const primary = toolSessionOf(session.getToolByName("read"));
			const advisor = startAdvisor(session);
			expect(advisor.toolSession).not.toBe(primary);
			const stores: Array<[string, EditStore]> = [
				["tool", getEditStore(primary)],
				["advisor", advisor.store],
				["session", (session.editStore ??= new EditStore())],
			];
			expectIndependent(stores);
			const failure = new Error("injected transcript close failure");
			const close = vi.spyOn(session.sessionManager, "close").mockRejectedValue(failure);
			try {
				// Transcript-retention support reads the extra field. Without it, a failed close
				// keeps the transcript either way; neither policy may retain native snapshots.
				const options = { drainTimeoutMs: 5_000, keepTranscriptAfterFailedClose };
				await expect(session.dispose(options)).rejects.toBe(failure);
			} finally {
				close.mockRestore();
			}
			expect(session.isDisposed).toBe(true);
			for (const [name, store] of stores) {
				const kept = store.headText(file);
				store.recordSnapshot(file, "late after failed close\n");
				seen[`${name}/${keepTranscriptAfterFailedClose}`] = { kept, keptLate: store.headText(file) };
			}
		}
		const closed = { kept: null, keptLate: null };
		expect(seen).toEqual({
			"tool/false": closed,
			"advisor/false": closed,
			"session/false": closed,
			"tool/true": closed,
			"advisor/true": closed,
			"session/true": closed,
		});
	}, 60_000);
});
