/**
 * An SDK embedder that runs several top-level sessions in one process: closing one ends only the agents of its own
 * tree, at the time and in the way its own close says. The process-wide teardown (the global agent lifecycle) runs
 * only when no other top-level session is live, closing or starting, and a close is one teardown however often it is
 * called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createSessionTeardown } from "@oh-my-pi/pi-coding-agent/modes/session-teardown";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as memoryBackendModule from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getSecurityCoordinator } from "@oh-my-pi/pi-coding-agent/security/coordinator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serveRegistry } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import * as titleClient from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { type postmortem, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const storage = new FileSessionStorage();

/** A subagent's live session that records each dispose it gets. */
interface Child {
	calls: (AgentSessionDisposeOptions | undefined)[];
	session: AgentSession;
}

function child(onDispose?: () => void): Child {
	const calls: (AgentSessionDisposeOptions | undefined)[] = [];
	const session = {
		dispose: async (options?: AgentSessionDisposeOptions) => {
			calls.push(options);
			onDispose?.();
		},
	} as unknown as AgentSession;
	return { calls, session };
}

/**
 * A finished subagent of a top-level session (`owner`, its root owner) that the global lifecycle holds, its
 * transcript at `sessionFile` when given.
 */
function adopt(id: string, owner: string | undefined, onDispose?: () => void, sessionFile?: string): Child {
	const agent = child(onDispose);
	const ref = AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		rootOwner: owner,
		session: agent.session,
		status: "idle",
		...(sessionFile === undefined ? {} : { sessionFile }),
	});
	AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 }, ref);
	return agent;
}

/** Write a root transcript's header to `file`. */
async function writeSessionHeader(file: string, id: string, cwd: string): Promise<void> {
	const timestamp = new Date().toISOString();
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd })}\n`,
	);
}

/** Write the transcript of a task worker `id` in `rootFile`'s tree; returns its path. */
async function writeWorkerTranscript(rootFile: string, id: string, cwd: string): Promise<string> {
	const timestamp = new Date().toISOString();
	const file = `${rootFile.slice(0, -".jsonl".length)}/${id}.jsonl`;
	const entries = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd },
		{
			type: "session_init",
			id: "init",
			parentId: null,
			timestamp,
			systemPrompt: ["review"],
			task: "review",
			tools: ["read"],
			agent: "task",
		},
		{
			type: "message",
			id: "msg",
			parentId: "init",
			timestamp,
			message: { role: "user", content: "review", timestamp: Date.parse(timestamp) },
		},
	];
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

/** Register `rootFile`'s parked workers with no root owner, as a scan handed none does. */
async function scanWithoutOwner(rootFile: string): Promise<void> {
	await registerPersistedSubagents(AgentRegistry.global(), rootFile, { storage });
}

/** Revive the parked worker `id` into a recording stand-in. */
async function revive(id: string): Promise<Child> {
	const worker = child();
	await AgentLifecycleManager.global().ensureLive(id, { reviverFactory: async () => async () => worker.session });
	return worker;
}

/**
 * A session storage whose next refresh waits until released, or fails: a switch paused, or failed, after it gave up
 * its old journal. It can also fail the first refresh after a rename (a move that fails once its journal moved, so it
 * rolls back) and its nth rename from now (a rollback whose rename back fails).
 */
class PausingStorage extends FileSessionStorage {
	#pause: { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	#failRefresh = false;
	#failRefreshAfterRename: "armed" | "renamed" | undefined;
	#failRenameIn = 0;
	pauseNextRefresh(): { reached: Promise<void>; release: () => void } {
		const pause = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		this.#pause = pause;
		return { reached: pause.reached.promise, release: () => pause.release.resolve() };
	}
	failNextRefresh(): void {
		this.#failRefresh = true;
	}
	/** Fail the first refresh after the next rename. */
	failRefreshAfterNextRename(): void {
		this.#failRefreshAfterRename = "armed";
	}
	/** Fail the `nth` rename from now (1: the next). */
	failRenameCall(nth: number): void {
		this.#failRenameIn = nth;
	}
	async refresh(): Promise<void> {
		if (this.#failRefresh || this.#failRefreshAfterRename === "renamed") {
			this.#failRefresh = false;
			this.#failRefreshAfterRename = undefined;
			throw new Error("refresh failed");
		}
		const pause = this.#pause;
		if (!pause) return;
		this.#pause = undefined;
		pause.reached.resolve();
		await pause.release.promise;
	}
	override async rename(from: string, to: string): Promise<void> {
		if (this.#failRenameIn > 0 && --this.#failRenameIn === 0) throw new Error("rename failed");
		await super.rename(from, to);
		if (this.#failRefreshAfterRename === "armed") this.#failRefreshAfterRename = "renamed";
	}
}

interface Root {
	session: AgentSession;
	owner: string | undefined;
}

describe("closing one of several top-level sessions in one process", () => {
	let dir: TempDir;
	let closeAuth: () => void;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeEach(() => {
		dir = TempDir.createSync("@omp-top-level-close-");
		const authStorage = createInMemoryAuthStorage();
		closeAuth = () => authStorage.close();
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		// A close a test made fail returns its rejection again; the test already checked it.
		for (const session of sessions.splice(0).reverse())
			await session.dispose({ ownedJobsEnd: "stop" }).catch(() => {});
		closeAuth();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		dir.removeSync();
	});

	/**
	 * A top-level session with its own agent registry, as an SDK embedder runs several (`docs/sdk.md`): on a new
	 * transcript under `name`, or resuming `transcript`.
	 */
	async function root(
		name: string,
		options: {
			bind?: boolean;
			transcript?: string;
			storage?: FileSessionStorage;
			settings?: Record<string, unknown>;
		} = {},
	): Promise<Root> {
		const registry = new AgentRegistry();
		const sessionStorage = options.storage ?? storage;
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry,
			settings: Settings.isolated({ "async.enabled": false, ...options.settings }),
			bindProcessState: options.bind ?? true,
			agentRegistry: registry,
			sessionManager: options.transcript
				? await SessionManager.open(options.transcript, path.dirname(options.transcript), sessionStorage)
				: SessionManager.create(dir.path(), dir.join(name), sessionStorage),
			enableMCP: false,
			enableLsp: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
		});
		sessions.push(session);
		return { session, owner: registry.get(MAIN_AGENT_ID)?.rootOwner };
	}

	/** `root`'s transcript, its header written so another root can resume it. */
	async function transcriptOf(root: Root): Promise<string> {
		const file = root.session.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		if (!(await Bun.file(file).exists())) await writeSessionHeader(file, path.basename(file, ".jsonl"), dir.path());
		return file;
	}

	/** Holds the next session close at its first teardown step until the returned `proceed` resolves. */
	function holdNextClose(): { reached: Promise<void>; proceed: () => void } {
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		vi.spyOn(VibeSessionRegistry.global(), "suspendScope").mockImplementationOnce(async () => {
			reached.resolve();
			await proceed.promise;
			return 0;
		});
		return { reached: reached.promise, proceed: () => proceed.resolve() };
	}

	it("keeps the agent of a session started while the last bound session closes", async () => {
		// If this regresses, the last bound session's close tears the global lifecycle down with every agent in it,
		// also one of a session the embedder started meanwhile.
		const a = await root("a");
		const own = adopt("Own", a.owner);
		const held = holdNextClose();
		const closing = a.session.dispose();
		let other: Child | undefined;
		try {
			await held.reached;
			const b = await root("b");
			other = adopt("Other", b.owner);
		} finally {
			held.proceed();
			await closing;
		}
		expect([own.calls.length, other?.calls.length]).toEqual([1, 0]);
	}, 60_000);

	it("keeps an unbound session's agent when the last bound session closes", async () => {
		// If this regresses, a session that does not bind the process state loses its agents when the one that does
		// closes, as if that close were the process exit.
		const a = await root("a");
		const b = await root("b", { bind: false });
		const own = adopt("Own", a.owner);
		const other = adopt("Other", b.owner);
		await a.session.dispose();
		expect([own.calls.length, other.calls.length]).toEqual([1, 0]);
		// Control: its own close still ends it.
		await b.session.dispose();
		expect(other.calls.length).toBe(1);
	}, 60_000);

	it("keeps a later session's agent when a closed session is closed again", async () => {
		// If this regresses, a repeat close of a session that ended as the process exit tears down the global
		// lifecycle again, with the agents of a session started after the first close.
		const a = await root("a");
		await a.session.dispose();
		const b = await root("b");
		const other = adopt("Other", b.owner);
		await a.session.dispose();
		expect(other.calls.length).toBe(0);
	}, 60_000);

	it("ends a session's agents as its own close says when another session's close overlaps it", async () => {
		// If this regresses, a default close that takes itself for the process exit releases, as a shutdown, the agent
		// of a session whose own close is stopping it.
		const a = await root("a");
		const b = await root("b");
		const own = adopt("Own", a.owner);
		const held = holdNextClose();
		const stopping = a.session.dispose({ ownedJobsEnd: "stop" });
		try {
			await held.reached;
			await b.session.dispose();
		} finally {
			held.proceed();
			await stopping;
		}
		expect(own.calls.map(call => call?.ownedJobsEnd)).toEqual(["stop"]);
	}, 60_000);

	it("keeps a restored worker that records no owner when a session whose tree it is not in closes", async () => {
		// If this regresses, a worker restored without a root owner (a transcript scanned with none) is released by the
		// close of any top-level session under the same id.
		const a = await root("a");
		const b = await root("b");
		const rootFile = b.session.sessionManager.getSessionFile();
		if (!rootFile) throw new Error("Expected a persisted session file");
		const timestamp = new Date().toISOString();
		const header = (id: string) => ({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp,
			cwd: dir.path(),
		});
		const init = {
			type: "session_init",
			id: "init",
			parentId: null,
			timestamp,
			systemPrompt: ["review"],
			task: "review",
			tools: ["read"],
			agent: "task",
		};
		const message = {
			type: "message",
			id: "msg",
			parentId: "init",
			timestamp,
			message: { role: "user", content: "review", timestamp: Date.parse(timestamp) },
		};
		await Bun.write(rootFile, `${JSON.stringify(header("root"))}\n`);
		await Bun.write(
			`${rootFile.slice(0, -".jsonl".length)}/Worker.jsonl`,
			`${[header("Worker"), init, message].map(entry => JSON.stringify(entry)).join("\n")}\n`,
		);
		const registry = AgentRegistry.global();
		await registerPersistedSubagents(registry, rootFile, { storage });
		expect(registry.get("Worker")?.rootOwner).toBeUndefined();
		const worker = child();
		await AgentLifecycleManager.global().ensureLive("Worker", {
			reviverFactory: async () => async () => worker.session,
		});
		const own = adopt("Own", a.owner);
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect([own.calls.length, worker.calls.length]).toEqual([1, 0]);
		// Control: the close of the session whose transcript tree holds it ends it.
		await b.session.dispose({ ownedJobsEnd: "stop" });
		expect(worker.calls.length).toBe(1);
	}, 60_000);

	it("releases the agents its close selected, not another session's agent that took one's id meanwhile", async () => {
		// If this regresses, a close selects its agents by owner, then releases them by id: an agent of another session
		// registered under a selected id while the close runs (here from a release hook) is released instead.
		const a = await root("a");
		const b = await root("b");
		let replacement: Child | undefined;
		const first = adopt("First", a.owner, () => {
			replacement = adopt("Slot", b.owner);
		});
		adopt("Slot", a.owner);
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect([first.calls.length, replacement?.calls.length]).toEqual([1, 0]);
		expect(AgentRegistry.global().get("Slot")?.rootOwner).toBe(b.owner);
	}, 60_000);

	it("ends a worker it revived after a /new, and keeps the worker a root that resumed the journal it left revived", async () => {
		// If this regresses, a root that moved to a new transcript no longer owns the worker it revived from the one it
		// left (the close looked only at its current transcript), and that worker outlives its root's close.
		const a = await root("a");
		const b = await root("b");
		const other = adopt("Other", b.owner);
		const aFile = await transcriptOf(a);
		await writeWorkerTranscript(aFile, "Worker", dir.path());
		await scanWithoutOwner(aFile);
		const worker = await revive("Worker");
		await a.session.newSession();
		// A third root resumes the journal A left and revives a worker of its own from it.
		const c = await root("c", { transcript: aFile });
		await writeWorkerTranscript(aFile, "Later", dir.path());
		await scanWithoutOwner(aFile);
		const later = await revive("Later");
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect([worker.calls.length, later.calls.length, other.calls.length]).toEqual([1, 0, 0]);
		await c.session.dispose({ ownedJobsEnd: "stop" });
		expect(later.calls.length).toBe(1);
	}, 60_000);

	it("owns a worker whose revival it started before a /new, though another root resumed the journal it left", async () => {
		// If this regresses, a worker still being revived at the handoff is parked then, so the handoff leaves it
		// unbound, and the root that resumed the journal takes it by containment: the reviving root's close keeps it.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		await writeWorkerTranscript(aFile, "Reviving", dir.path());
		await scanWithoutOwner(aFile);
		const worker = child();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const revival = AgentLifecycleManager.global().ensureLive("Reviving", {
			reviverFactory: async () => {
				entered.resolve();
				await gate.promise;
				return async () => worker.session;
			},
		});
		let c: Root | undefined;
		try {
			await entered.promise;
			await a.session.newSession();
			c = await root("c", { transcript: aFile });
		} finally {
			gate.resolve();
			await revival;
		}
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(worker.calls.length).toBe(1);
		await c?.session.dispose({ ownedJobsEnd: "stop" });
	}, 60_000);

	it("keeps the worker of a root that resumed a transcript nested in the closing root's tree", async () => {
		// If this regresses, the containment fallback hands the outer root a worker the nested root revived from its own
		// subtree: the outer root's close disposes it.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		const nestedFile = `${aFile.slice(0, -".jsonl".length)}/Nested.jsonl`;
		await writeSessionHeader(nestedFile, "nested", dir.path());
		const b = await root("b", { transcript: nestedFile });
		await writeWorkerTranscript(nestedFile, "Revived", dir.path());
		await scanWithoutOwner(nestedFile);
		const revived = await revive("Revived");
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(revived.calls.length).toBe(0);
		// Control: the nested root's own close releases it.
		await b.session.dispose({ ownedJobsEnd: "stop" });
		expect(revived.calls.length).toBe(1);
	}, 60_000);

	it("does not bind a nested root's live worker to the outer root at the outer root's /new", async () => {
		// If this regresses, the handoff binds to the departing root a live worker it is not the deepest container of:
		// the outer root's close then disposes the nested root's worker.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		const nestedFile = `${aFile.slice(0, -".jsonl".length)}/Nested.jsonl`;
		await writeSessionHeader(nestedFile, "nested", dir.path());
		const b = await root("b", { transcript: nestedFile });
		const live = adopt("Live", undefined, undefined, `${nestedFile.slice(0, -".jsonl".length)}/Live.jsonl`);
		await a.session.newSession();
		expect(AgentRegistry.global().get("Live")?.rootOwner).toBeUndefined();
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(live.calls.length).toBe(0);
		await b.session.dispose({ ownedJobsEnd: "stop" });
		expect(live.calls.length).toBe(1);
	}, 60_000);

	it("releases an ownerless agent that no root's tree contains when the only root under its id closes", async () => {
		const a = await root("a");
		const stray = adopt("Stray", undefined, undefined, path.join(dir.path(), "elsewhere", "Stray.jsonl"));
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(stray.calls.length).toBe(1);
	}, 60_000);

	it("leaves a parked worker unbound at the handoff, for the root that revives it", async () => {
		// If this regresses, the handoff binds a parked worker to the departing root: the root that resumes that journal
		// and revives the worker cannot keep it past the departing root's close.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		await writeWorkerTranscript(aFile, "Parked", dir.path());
		await scanWithoutOwner(aFile);
		await a.session.newSession();
		expect(AgentRegistry.global().get("Parked")?.rootOwner).toBeUndefined();
		const b = await root("b", { transcript: aFile });
		const parked = await revive("Parked");
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(parked.calls.length).toBe(0);
		await b.session.dispose({ ownedJobsEnd: "stop" });
		expect(parked.calls.length).toBe(1);
	}, 60_000);

	it("binds its live workers before it gives up the journal it leaves, while another root resumes that journal", async () => {
		// If this regresses, a live worker of the departing root stays ownerless after its switch, so the departing
		// root's close no longer ends it; or the departing root keeps claiming the journal it handed off, and takes the
		// worker another root revives there meanwhile.
		const pausing = new PausingStorage();
		const a = await root("a", { storage: pausing });
		const aFile = await transcriptOf(a);
		await a.session.sessionManager.claimOpenedSession();
		const live = adopt("Live", undefined, undefined, `${aFile.slice(0, -".jsonl".length)}/Live.jsonl`);
		const otherFile = path.join(dir.join("a-other"), "other.jsonl");
		await writeSessionHeader(otherFile, "other", dir.path());
		const pause = pausing.pauseNextRefresh();
		const switching = a.session.sessionManager.setSessionFile(otherFile);
		let b: Root | undefined;
		let parked: Child | undefined;
		try {
			await pause.reached;
			// The switch gave up the old journal: its live worker is A's, and A no longer holds that journal.
			expect(AgentRegistry.global().get("Live")?.rootOwner).toBe(a.owner);
			b = await root("b", { transcript: aFile });
			await writeWorkerTranscript(aFile, "Parked", dir.path());
			await scanWithoutOwner(aFile);
			parked = await revive("Parked");
		} finally {
			pause.release();
			await switching;
		}
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect([live.calls.length, parked?.calls.length]).toEqual([1, 0]);
		await b?.session.dispose({ ownedJobsEnd: "stop" });
		expect(parked?.calls.length).toBe(1);
	}, 60_000);

	it("keeps the nested root's worker when the nested root's switch failed, at the outer root's close", async () => {
		// If this regresses, a nested root's live worker is left ownerless by a switch that gave up its journal and
		// failed, and the outer root's close takes it by containment.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		const nestedFile = `${aFile.slice(0, -".jsonl".length)}/Nested.jsonl`;
		await writeSessionHeader(nestedFile, "nested", dir.path());
		const failing = new PausingStorage();
		const b = await root("b", { transcript: nestedFile, storage: failing });
		await b.session.sessionManager.claimOpenedSession();
		const live = adopt("Live", undefined, undefined, `${nestedFile.slice(0, -".jsonl".length)}/Live.jsonl`);
		const otherFile = path.join(dir.join("b-other"), "other.jsonl");
		await writeSessionHeader(otherFile, "other", dir.path());
		failing.failNextRefresh();
		await expect(b.session.sessionManager.setSessionFile(otherFile)).rejects.toThrow("refresh failed");
		expect(b.session.sessionManager.getSessionFile()).toBe(nestedFile);
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(live.calls.length).toBe(0);
		// Control: the nested root, back on its journal, ends it.
		await b.session.dispose({ ownedJobsEnd: "stop" });
		expect(live.calls.length).toBe(1);
	}, 60_000);

	it("gives a parked worker revived after a nested root's failed switch to the nested root", async () => {
		// If this regresses, a failed switch leaves the nested root holding no transcript (its claim release is not
		// undone), so a parked worker revived from its journal binds to the outer root, whose close then ends it.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		const nestedFile = `${aFile.slice(0, -".jsonl".length)}/Nested.jsonl`;
		await writeSessionHeader(nestedFile, "nested", dir.path());
		const failing = new PausingStorage();
		const b = await root("b", { transcript: nestedFile, storage: failing });
		await b.session.sessionManager.claimOpenedSession();
		await writeWorkerTranscript(nestedFile, "Parked", dir.path());
		await scanWithoutOwner(nestedFile);
		const otherFile = path.join(dir.join("b-other"), "other.jsonl");
		await writeSessionHeader(otherFile, "other", dir.path());
		failing.failNextRefresh();
		await expect(b.session.sessionManager.setSessionFile(otherFile)).rejects.toThrow("refresh failed");
		const parked = await revive("Parked");
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(parked.calls.length).toBe(0);
		// Control: the nested root, back on its journal, ends it.
		await b.session.dispose({ ownedJobsEnd: "stop" });
		expect(parked.calls.length).toBe(1);
	}, 60_000);

	it("binds its live workers at a switch after its journal moved, and leaves the moved journal to a root that resumes it", async () => {
		// If this regresses, the claim still names the journal's path before the move: the switch's handoff binds
		// nothing under the moved journal and keeps claiming it, so its live worker stays ownerless and a worker another
		// root revives there is not that root's.
		const pausing = new PausingStorage();
		const a = await root("a", { storage: pausing });
		// The session writes its own journal, which claims it.
		a.session.sessionManager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		await a.session.sessionManager.flush();
		const movedCwd = dir.join("moved-project");
		await fs.promises.mkdir(movedCwd, { recursive: true });
		await a.session.sessionManager.moveTo(movedCwd, dir.join("moved-sessions"));
		const movedFile = a.session.sessionManager.getSessionFile();
		if (!movedFile) throw new Error("Expected the moved session file");
		const live = adopt("Live", undefined, undefined, `${movedFile.slice(0, -".jsonl".length)}/Live.jsonl`);
		const otherFile = path.join(dir.join("a-other"), "other.jsonl");
		await writeSessionHeader(otherFile, "other", dir.path());
		const pause = pausing.pauseNextRefresh();
		const switching = a.session.sessionManager.setSessionFile(otherFile);
		let b: Root | undefined;
		let parked: Child | undefined;
		try {
			await pause.reached;
			expect(AgentRegistry.global().get("Live")?.rootOwner).toBe(a.owner);
			b = await root("b", { transcript: movedFile });
			await writeWorkerTranscript(movedFile, "Parked", dir.path());
			await scanWithoutOwner(movedFile);
			parked = await revive("Parked");
			expect(AgentRegistry.global().get("Parked")?.rootOwner).toBe(b.owner);
		} finally {
			pause.release();
			await switching;
		}
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect([live.calls.length, parked?.calls.length]).toEqual([1, 0]);
	}, 60_000);

	it("refuses a worker's binding to a root owner that no live root holds", async () => {
		// If this regresses, a worker-hosted scan's roster scan binds a ref to the owner of a root that has already
		// retired: no live root's close then releases that ref.
		const a = await root("a");
		const registry = AgentRegistry.global() as AgentRegistry;
		const ref = registry.register({
			id: "Worker-Ref",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: child().session,
			status: "idle",
		});
		const served = serveRegistry({} as never);
		expect(await served.bindRootOwner(registry, "Worker-Ref", "a-retired-root", ref)).toBe(false);
		expect(registry.get("Worker-Ref")?.rootOwner).toBeUndefined();
		// Control: a live root's owner binds.
		expect(await served.bindRootOwner(registry, "Worker-Ref", a.owner as string, ref)).toBe(true);
		expect(registry.get("Worker-Ref")?.rootOwner).toBe(a.owner);
	}, 60_000);

	it("keeps its claim on the journal a failed move put back, so its next switch binds its live worker there", async () => {
		// If this regresses, a move that renamed the journal and then rolled it back leaves the claim naming the moved
		// path: the next switch's handoff binds nothing under the journal and the live worker stays ownerless.
		const faulty = new PausingStorage();
		const a = await root("a", { storage: faulty });
		a.session.sessionManager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		await a.session.sessionManager.ensureOnDisk();
		const original = a.session.sessionManager.getSessionFile();
		if (!original) throw new Error("Expected a persisted session file");
		const live = adopt("Live", undefined, undefined, `${original.slice(0, -".jsonl".length)}/Live.jsonl`);
		const movedCwd = dir.join("moved-project");
		await fs.promises.mkdir(movedCwd, { recursive: true });
		faulty.failRefreshAfterNextRename();
		await expect(a.session.sessionManager.moveTo(movedCwd, dir.join("moved-sessions"))).rejects.toThrow(
			"refresh failed",
		);
		expect(a.session.sessionManager.getSessionFile()).toBe(original);
		const otherFile = path.join(dir.join("a-other"), "other.jsonl");
		await writeSessionHeader(otherFile, "other", dir.path());
		const pause = faulty.pauseNextRefresh();
		const switching = a.session.sessionManager.setSessionFile(otherFile);
		try {
			await pause.reached;
			expect(AgentRegistry.global().get("Live")?.rootOwner).toBe(a.owner);
		} finally {
			pause.release();
			await switching;
		}
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(live.calls.length).toBe(1);
	}, 60_000);

	it("follows its journal where a failed move's rename back left it", async () => {
		// If this regresses, a move whose rollback cannot rename the journal back reports the old path, where no file
		// is, while the journal and its claim are at the destination: the session writes and hands off the wrong path.
		const faulty = new PausingStorage();
		const a = await root("a", { storage: faulty });
		a.session.sessionManager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		await a.session.sessionManager.ensureOnDisk();
		const original = a.session.sessionManager.getSessionFile();
		if (!original) throw new Error("Expected a persisted session file");
		const movedCwd = dir.join("moved-project");
		await fs.promises.mkdir(movedCwd, { recursive: true });
		const destination = path.join(dir.join("moved-sessions"), path.basename(original));
		faulty.failRefreshAfterNextRename();
		faulty.failRenameCall(2);
		await expect(a.session.sessionManager.moveTo(movedCwd, dir.join("moved-sessions"))).rejects.toThrow("rollback");
		expect(fs.existsSync(destination)).toBe(true);
		expect(a.session.sessionManager.getSessionFile()).toBe(destination);
		const live = adopt("Live", undefined, undefined, `${destination.slice(0, -".jsonl".length)}/Live.jsonl`);
		const otherFile = path.join(dir.join("a-other"), "other.jsonl");
		await writeSessionHeader(otherFile, "other", dir.path());
		const pause = faulty.pauseNextRefresh();
		const switching = a.session.sessionManager.setSessionFile(otherFile);
		try {
			await pause.reached;
			expect(AgentRegistry.global().get("Live")?.rootOwner).toBe(a.owner);
		} finally {
			pause.release();
			await switching;
		}
	}, 60_000);

	it("registers a worker's roster record without an owner no live root holds", async () => {
		// If this regresses, a worker's roster scan after its root retired registers a parked record carrying the
		// retired root's owner: no live root's close releases it.
		const a = await root("a");
		const registry = AgentRegistry.global() as AgentRegistry;
		const served = serveRegistry({} as never);
		const input = (id: string, rootOwner: string) => ({
			id,
			displayName: "task",
			kind: "sub" as const,
			parentId: MAIN_AGENT_ID,
			rootOwner,
			session: null,
			status: "parked" as const,
		});
		await served.registerIfAvailable(registry, input("Retired-Ref", "a-retired-root"), null);
		expect(registry.get("Retired-Ref")?.rootOwner).toBeUndefined();
		// Control: a live root's owner is kept.
		await served.registerIfAvailable(registry, input("Live-Ref", a.owner as string), null);
		expect(registry.get("Live-Ref")?.rootOwner).toBe(a.owner);
	}, 60_000);

	it("ends a worker that a worker bound to it after its close chose its agents and before it retired", async () => {
		// If this regresses, an ownership a worker binds while the close releases its agents is accepted (the root is
		// still live) but never released: the worker outlives its root's close.
		const a = await root("a");
		const b = await root("b");
		const bFile = await transcriptOf(b);
		// An ownerless worker under B's journal: A's close does not choose it.
		const late = adopt("Late", undefined, undefined, `${bFile.slice(0, -".jsonl".length)}/Late.jsonl`);
		const lateRef = AgentRegistry.global().get("Late");
		const served = serveRegistry({} as never);
		// While A's close releases its own agent, a worker binds the ownerless one to A.
		adopt("Own", a.owner, () => {
			void served.bindRootOwner(AgentRegistry.global() as AgentRegistry, "Late", a.owner as string, lateRef);
		});
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(late.calls.length).toBe(1);
		// Control: B is live, and its own worker untouched.
		expect(b.session.isDisposed).toBe(false);
	}, 60_000);

	it("forgets the security coordinators of a root that closed, with their job manager", async () => {
		// If this regresses, each closed root's coordinator stays cached for the life of the process, holding the
		// root's job manager.
		const a = await root("a");
		const b = await root("b");
		const host = (owner: string | undefined) => ({
			cwd: dir.path(),
			settings: Settings.isolated(),
			authStorage: modelRegistry.authStorage,
			modelRegistry,
			sessionId: "shared-session",
			rootOwner: owner,
		});
		const aCoordinator = getSecurityCoordinator(host(a.owner));
		const bCoordinator = getSecurityCoordinator(host(b.owner));
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(getSecurityCoordinator(host(a.owner))).not.toBe(aCoordinator);
		// Control: a live root keeps its coordinator.
		expect(getSecurityCoordinator(host(b.owner))).toBe(bCoordinator);
	}, 60_000);

	it("leaves an ownerless live worker unbound when a roster scan's root ties with another on its journal", async () => {
		// If this regresses, a roster scan binds a worker to the scanning root though another root holds the same
		// journal: the scanning root's close ends it while the other root is live.
		const a = await root("a");
		const aFile = await transcriptOf(a);
		const c = await root("c", { transcript: aFile });
		const workerFile = await writeWorkerTranscript(aFile, "Shared", dir.path());
		const shared = adopt("Shared", undefined, undefined, workerFile);
		await ensurePersistedRoster(AgentRegistry.global(), aFile, storage, a.owner);
		expect(AgentRegistry.global().get("Shared")?.rootOwner).toBeUndefined();
		await a.session.dispose({ ownedJobsEnd: "stop" });
		expect(shared.calls.length).toBe(0);
		// Control: the last root on the journal ends it.
		await c.session.dispose({ ownedJobsEnd: "stop" });
		expect(shared.calls.length).toBe(1);
	}, 60_000);

	it("retires a close whose cleanup throws, and rejects it with the dispose's own error", async () => {
		// If this regresses, a cleanup callback that throws skips the close's retirement: the root stays counted, and
		// the process exit never comes. Or its error hides the dispose's own.
		vi.spyOn(modelRegistry.authStorage.credentials, "onDisabled").mockReturnValueOnce(() => {
			throw new Error("unsubscribe failed");
		});
		const originalDispose = AgentSession.prototype.dispose;
		vi.spyOn(AgentSession.prototype, "dispose").mockImplementationOnce(async function (
			this: AgentSession,
			options?: AgentSessionDisposeOptions,
		) {
			await originalDispose.call(this, options);
			throw new Error("close failed");
		});
		const a = await root("a");
		const b = await root("b");
		const residual = adopt("Residual", "an-ended-root");
		await expect(a.session.dispose({ ownedJobsEnd: "stop" })).rejects.toThrow("close failed");
		await b.session.dispose();
		expect(residual.calls.length).toBe(1);
	}, 60_000);

	it("joins a dispose a disposer makes during the close, with the first close's options", async () => {
		// If this regresses, a plain dispose made by a disposer while a stopping close runs starts a second close, which
		// takes itself for the process exit and tears the lifecycle down with another root's agent.
		const a = await root("a");
		const foreign = adopt("Foreign", "another-root");
		const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
		let inner: Promise<void> | undefined;
		a.session.addDisposer(() => {
			inner = a.session.dispose();
		});
		const outer = a.session.dispose({ ownedJobsEnd: "stop" });
		await outer;
		expect(inner).toBe(outer);
		expect([lifecycleDispose.mock.calls.length, foreign.calls.length]).toEqual([0, 0]);
	}, 60_000);

	describe("the terminal's teardown", () => {
		/** The teardown InteractiveMode builds: the exit's close reserved first, then beginDispose, the draft, the close. */
		function terminalTeardown(session: AgentSession) {
			const exit = (reason?: postmortem.Reason): AgentSessionDisposeOptions => ({
				reason,
				keepTranscriptAfterFailedClose: true,
				processExit: true,
			});
			return createSessionTeardown({
				reserveDispose: reason => session.reserveDispose(exit(reason)),
				getDraftText: () => "",
				beginDispose: () => session.beginDispose(),
				saveDraft: async () => {},
				disposeSession: async (reason, reservation) => {
					await (reservation ? reservation.start() : session.dispose(exit(reason)));
				},
			});
		}

		it("joins a disposer's plain dispose to the reserved exit, flag included", async () => {
			// If this regresses, a disposer that `beginDispose` runs makes the first, plain close, and the exit's flag
			// is lost: with a helper live, the process exit does not tear the lifecycle down.
			const a = await root("a");
			const helper = await root("helper", { bind: false });
			const helperWorker = adopt("HelperWorker", helper.owner);
			const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
			let taken: Promise<void> | undefined;
			a.session.addDisposer(() => {
				taken = a.session.dispose();
			});
			await terminalTeardown(a.session)();
			expect(a.session.dispose()).toBe(taken as Promise<void>);
			expect([lifecycleDispose.mock.calls.length, helperWorker.calls.length]).toEqual([1, 1]);
		}, 60_000);

		it("settles the reserved promise when a step before the close throws, and lets a later close run", async () => {
			// If this regresses, a disposer that took the reserved promise and then threw leaves that promise pending
			// forever, and no later close of the session can run.
			const a = await root("a");
			let taken: Promise<void> | undefined;
			a.session.addDisposer(() => {
				taken = a.session.dispose();
				throw new Error("disposer failed");
			});
			await expect(terminalTeardown(a.session)()).rejects.toThrow("disposer failed");
			await expect(taken as Promise<void>).rejects.toThrow("disposer failed");
			await a.session.dispose({ ownedJobsEnd: "stop" });
			expect(a.session.isDisposed).toBe(true);
		}, 60_000);

		it("runs the exit steps for a flagged reservation made after the session's close settled", async () => {
			// If this regresses, the terminal's teardown of a session whose close already ended runs nothing, where
			// hotfix 4 ran the process exit's steps again: the lifecycle teardown and the model clients' drop.
			const a = await root("a");
			await a.session.dispose({ ownedJobsEnd: "stop" });
			const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
			let drops = 0;
			const shutdown = titleClient.shutdownTinyTitleClient;
			vi.spyOn(titleClient, "shutdownTinyTitleClient").mockImplementation(async () => {
				drops++;
				await shutdown();
			});
			await terminalTeardown(a.session)();
			expect([lifecycleDispose.mock.calls.length, drops]).toEqual([1, 1]);
		}, 60_000);

		it("publishes one close for a repeated exit, which a flagged dispose during it joins", async () => {
			// If this regresses, the repeat a flagged reservation makes after a settled close is a promise its holder
			// never sees, and a flagged dispose during the repeat starts a second lifecycle teardown.
			const a = await root("a");
			await a.session.dispose({ ownedJobsEnd: "stop" });
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const lifecycleDispose = AgentLifecycleManager.prototype.dispose;
			const calls = vi.spyOn(AgentLifecycleManager.prototype, "dispose").mockImplementation(async function (
				this: AgentLifecycleManager,
				...args: Parameters<AgentLifecycleManager["dispose"]>
			) {
				entered.resolve();
				await gate.promise;
				return await lifecycleDispose.apply(this, args);
			});
			const reservation = a.session.reserveDispose({ processExit: true });
			const started = reservation.start();
			await entered.promise;
			const joined = a.session.dispose({ processExit: true });
			gate.resolve();
			await started;
			expect([started === reservation.promise, joined === reservation.promise, calls.mock.calls.length]).toEqual([
				true,
				true,
				1,
			]);
		}, 60_000);

		it("publishes a flagged dispose's repeat too, which a flagged dispose during it joins", async () => {
			// If this regresses, a flagged dispose after a settled close runs its repeat unpublished: a second flagged
			// dispose during it starts another lifecycle teardown.
			const a = await root("a");
			await a.session.dispose({ ownedJobsEnd: "stop" });
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const lifecycleDispose = AgentLifecycleManager.prototype.dispose;
			const calls = vi.spyOn(AgentLifecycleManager.prototype, "dispose").mockImplementation(async function (
				this: AgentLifecycleManager,
				...args: Parameters<AgentLifecycleManager["dispose"]>
			) {
				entered.resolve();
				await gate.promise;
				return await lifecycleDispose.apply(this, args);
			});
			const first = a.session.dispose({ processExit: true });
			await entered.promise;
			const second = a.session.dispose({ processExit: true });
			gate.resolve();
			await first;
			expect([second === first, calls.mock.calls.length]).toEqual([true, 1]);
		}, 60_000);

		it("rejects a repeated exit's reservation that a failed step gave up", async () => {
			const a = await root("a");
			await a.session.dispose({ ownedJobsEnd: "stop" });
			const reservation = a.session.reserveDispose({ processExit: true });
			reservation.release(new Error("step failed"));
			await expect(reservation.promise).rejects.toThrow("step failed");
			// Control: a later flagged close still repeats the exit.
			const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
			await a.session.dispose({ processExit: true });
			expect(lifecycleDispose.mock.calls.length).toBe(1);
		}, 60_000);
	});

	it("does not take an embedded ACP connection's disconnect for the process exit", async () => {
		// If this regresses, an embedder's reusable ACP connection that disconnects tears the agent lifecycle down, with
		// the agents of the embedder's other roots.
		const a = await root("a");
		const own = adopt("Own", a.owner);
		const b = await root("b");
		const connection = {
			sessionUpdate: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(
			connection,
			async () => {
				throw new Error("No new sessions");
			},
			b.session,
		);
		const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
		await acp.dispose();
		expect([own.calls.length, lifecycleDispose.mock.calls.length]).toEqual([0, 0]);
	}, 60_000);

	describe("the process exit's teardown", () => {
		/** Counts the drops of the process's tiny-model client: one per process-wide teardown. */
		let drops: number;
		beforeEach(() => {
			drops = 0;
			const shutdown = titleClient.shutdownTinyTitleClient;
			vi.spyOn(titleClient, "shutdownTinyTitleClient").mockImplementation(async () => {
				drops++;
				await shutdown();
			});
		});

		it("runs at a close that says it is the process exit, whatever other root is live", async () => {
			// If this regresses, an embedder's own exit cannot end the process-wide state while one of its sessions
			// (here one that does not bind process state) is still live: its clients stay connected.
			const a = await root("a");
			const unbound = await root("unbound", { bind: false });
			const other = adopt("Other", unbound.owner);
			await a.session.dispose({ processExit: true });
			expect([drops, other.calls.length]).toEqual([1, 1]);
		}, 60_000);

		it("is owed past unbound and failed starts, and runs at the last root's end", async () => {
			const a = await root("a");
			const first = await root("first", { bind: false });
			await a.session.dispose();
			expect(drops).toBe(0);
			const second = await root("second", { bind: false });
			// A start that fails: its session manager throws at its first use.
			const broken = new Proxy(
				{},
				{
					get: () => {
						throw new Error("start failed");
					},
				},
			) as unknown as SessionManager;
			await expect(
				createAgentSession({ cwd: dir.path(), agentDir: dir.path(), modelRegistry, sessionManager: broken }),
			).rejects.toThrow("start failed");
			await first.session.dispose({ ownedJobsEnd: "stop" });
			expect(drops).toBe(0);
			await second.session.dispose({ ownedJobsEnd: "stop" });
			expect(drops).toBe(1);
		}, 60_000);

		it("is cancelled by a bound root that starts while the eligible close waits", async () => {
			// If this regresses, a close that was the process exit when it began tears the process down at the end of a
			// bound root started during its wait, though that root's own close said "stop".
			const a = await root("a");
			const held = holdNextClose();
			const closing = a.session.dispose();
			let b: Root | undefined;
			try {
				await held.reached;
				b = await root("b");
			} finally {
				held.proceed();
				await closing;
			}
			await b?.session.dispose({ ownedJobsEnd: "stop" });
			expect(drops).toBe(0);
		}, 60_000);

		it("is cancelled by the bound start when a bound and an unbound root start in the same wait", async () => {
			const a = await root("a");
			const held = holdNextClose();
			const closing = a.session.dispose();
			let bound: Root | undefined;
			let unbound: Root | undefined;
			try {
				await held.reached;
				unbound = await root("unbound", { bind: false });
				bound = await root("bound");
			} finally {
				held.proceed();
				await closing;
			}
			await unbound?.session.dispose({ ownedJobsEnd: "stop" });
			await bound?.session.dispose({ ownedJobsEnd: "stop" });
			expect(drops).toBe(0);
		}, 60_000);

		it("does not owe the teardown again when a bound root starts during the fallback close's own dispose", async () => {
			// If this regresses, the fallback close that tore the lifecycle down owes the rest of the teardown when it
			// finds a root started meanwhile, though that root binds process state: that root's later "stop" close
			// then tears the lifecycle down and drops the clients.
			const a = await root("a");
			let b: Root | undefined;
			const close = a.session.sessionManager.close.bind(a.session.sessionManager);
			vi.spyOn(a.session.sessionManager, "close").mockImplementationOnce(async (...args) => {
				b = await root("b");
				return await close(...args);
			});
			const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
			await a.session.dispose();
			expect(b).toBeDefined();
			const afterA = lifecycleDispose.mock.calls.length;
			await b?.session.dispose({ ownedJobsEnd: "stop" });
			expect([afterA, lifecycleDispose.mock.calls.length, drops]).toEqual([1, 1, 0]);
		}, 60_000);

		it("owes nothing when a bound root started during the fallback close's own dispose begins its close first", async () => {
			// If this regresses, the fallback close reads the bound root as gone (its close began) and owes the teardown:
			// that root's "stop" close then tears the lifecycle down and drops the clients.
			const a = await root("a");
			let b: Root | undefined;
			let bClosing: Promise<void> | undefined;
			const aDone = Promise.withResolvers<void>();
			const close = a.session.sessionManager.close.bind(a.session.sessionManager);
			vi.spyOn(a.session.sessionManager, "close").mockImplementationOnce(async (...args) => {
				b = await root("b");
				// B's own close begins now, and its manager's close waits until A's close has ended.
				const bClose = b.session.sessionManager.close.bind(b.session.sessionManager);
				vi.spyOn(b.session.sessionManager, "close").mockImplementationOnce(async (...bArgs) => {
					await aDone.promise;
					return await bClose(...bArgs);
				});
				bClosing = b.session.dispose({ ownedJobsEnd: "stop" });
				return await close(...args);
			});
			const lifecycleDispose = vi.spyOn(AgentLifecycleManager.prototype, "dispose");
			await a.session.dispose();
			aDone.resolve();
			await bClosing;
			expect([lifecycleDispose.mock.calls.length, drops]).toEqual([1, 0]);
		}, 60_000);

		it("keeps the teardown owed when a bound root registers during the fallback close and then fails to start", async () => {
			// If this regresses, the fallback close drops its debt because a bound root is present, though that root
			// never starts: once it fails, no root is left and the clients are never dropped.
			const a = await root("a");
			// B's memory startup, awaited at its start after it registered (B alone enables autolearn), waits until A's
			// close ended, then fails. Every other caller gets the real backend.
			const registered = Promise.withResolvers<void>();
			const aDone = Promise.withResolvers<void>();
			const resolveBackend = memoryBackendModule.resolveMemoryBackend;
			vi.spyOn(memoryBackendModule, "resolveMemoryBackend").mockImplementation(async settings => {
				const backend = await resolveBackend(settings);
				if (!cfgAutolearnEnabled.get(settings)) return backend;
				return Object.assign(Object.create(backend), {
					start: async () => {
						registered.resolve();
						await aDone.promise;
						throw new Error("late start failure");
					},
				});
			});
			let bStart: Promise<Root> | undefined;
			const close = a.session.sessionManager.close.bind(a.session.sessionManager);
			vi.spyOn(a.session.sessionManager, "close").mockImplementationOnce(async (...args) => {
				bStart = root("b", { settings: { "autolearn.enabled": true } });
				await registered.promise;
				return await close(...args);
			});
			await a.session.dispose();
			expect(drops).toBe(0);
			aDone.resolve();
			await expect(bStart).rejects.toThrow("late start failure");
			expect(drops).toBe(1);
		}, 60_000);
	});
});
