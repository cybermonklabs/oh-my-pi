/**
 * An SDK embedder that runs several top-level sessions in one process: closing one ends only the agents of its own
 * tree, at the time and in the way its own close says. The process-wide teardown (the global agent lifecycle) runs
 * only when no other top-level session is live, closing or starting, and a close is one teardown however often it is
 * called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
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

/** A finished subagent of a top-level session (`owner`, its root owner) that the global lifecycle holds. */
function adopt(id: string, owner: string | undefined, onDispose?: () => void): Child {
	const agent = child(onDispose);
	const ref = AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		rootOwner: owner,
		session: agent.session,
		status: "idle",
	});
	AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 }, ref);
	return agent;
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
		for (const session of sessions.splice(0).reverse()) await session.dispose({ ownedJobsEnd: "stop" });
		closeAuth();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		dir.removeSync();
	});

	/** A top-level session with its own agent registry, as an SDK embedder runs several (`docs/sdk.md`). */
	async function root(name: string, options: { bind?: boolean } = {}): Promise<Root> {
		const registry = new AgentRegistry();
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry,
			settings: Settings.isolated({ "async.enabled": false }),
			bindProcessState: options.bind ?? true,
			agentRegistry: registry,
			sessionManager: SessionManager.create(dir.path(), dir.join(name), storage),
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
});
