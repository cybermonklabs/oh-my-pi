/**
 * The HUD's agents segment counts this session's agents, as the Agent Hub's roster lists them. The agent
 * registry is process-global, so after a `/new` or a switch it still holds the agents of the root left
 * behind; the hub refuses to list those for the current root (`agent-hub-runtime`'s `inSession`, the
 * regression of `agent-hub-session-scope.test.ts`). Both of the segment's counts — the running one and the
 * "in this session" one its hover label reads — go through that same rule, so neither can name an agent the
 * click into the hub cannot show.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { agentHubSessionFilter, createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { AgentHubOverlayComponent } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import { copyArtifactsUnderLease } from "../session/tree-under-lease";
import type { SessionStorageReads } from "@oh-my-pi/pi-coding-agent/session/writer-lease";

/** A live session handle whose own replies cost `cost`, as the registry and the cost sum read it. */
function liveSession(cost: number) {
	return {
		getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 }, assistantMessages: 0, toolCalls: 0 }),
		sessionManager: { getUsageStatistics: () => ({ cost, subagentCost: 0 }) },
		dispose: async () => {},
	} as unknown as AgentSession;
}

function nodes(root: NativeNode): NativeNode[] {
	const out: NativeNode[] = [root];
	for (const child of root.c ?? []) if ("k" in child) out.push(...nodes(child));
	return out;
}

function prop(node: NativeNode | undefined, name: string): unknown {
	return node?.p ? Reflect.get(node.p, name) : undefined;
}

/** A HUD segment's hover label: its title without the keyboard route after two spaces. */
function hoverLabel(segment: NativeNode | undefined): string {
	return String(prop(segment, "title")).split("  ")[0]!;
}

/** The roots of two sessions in one store, and the artifacts directory of each. */
interface Roots {
	cwd: string;
	sessionDir: string;
	storage: FileSessionStorage;
	left: string;
	current: string;
	/** The transcript path of a worker named `name` in `root`'s tree. */
	worker(root: string, ...name: string[]): string;
}

/** Two sessions written in one store: `left` is the root a `/new` or a switch left behind, `current` the one open. */
async function writeRoots(dir: TempDir): Promise<Roots> {
	const cwd = dir.path();
	const sessionDir = path.join(cwd, "sessions");
	const storage = new FileSessionStorage();
	const make = async (): Promise<string> => {
		const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		await manager.close();
		return file;
	};
	const left = await make();
	const current = await make();
	return {
		cwd,
		sessionDir,
		storage,
		left,
		current,
		worker: (root, ...name) =>
			path.join(root.slice(0, -".jsonl".length), ...name.slice(0, -1), `${name.at(-1)}.jsonl`),
	};
}

/** Interactive mode over `rootFile`, as a resume of it opens the session. */
async function startOn(roots: Roots, rootFile: string) {
	const sessionManager = await SessionManager.open(rootFile, roots.sessionDir, roots.storage, {
		initialCwd: roots.cwd,
		suppressBreadcrumb: true,
	});
	await sessionManager.loadHistory();
	const authStorage = await AuthStorage.create(path.join(roots.cwd, `auth-${crypto.randomUUID()}.db`));
	await authStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-test-anthropic" }]);
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing test model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager,
		settings: Settings.isolated({ "spelling.autocomplete": "off" }),
		modelRegistry,
	});
	const term = new VirtualTerminal(240, 40);
	const mode = new InteractiveMode(
		session,
		"test",
		() => {},
		undefined,
		undefined,
		undefined,
		new Composer({ terminal: term }),
	);
	await mode.init({ suppressWelcomeIntro: true });
	return {
		mode,
		agentsSegment: (): NativeNode | undefined => {
			mode.syncRunningSubagentBadge();
			return nodes(mode.describeHudPills()).find(
				node => node.key === "agents" && prop(node, "role") === "omp.hud.seg",
			);
		},
		close: async () => {
			mode.stop();
			await session.dispose();
			authStorage.close();
		},
	};
}

/** The ids the Agent Hub's roster lists for `rootFile`, read from what it renders. */
async function hubRoster(roots: Roots, rootFile: string, ids: readonly string[]): Promise<string[]> {
	const registry = AgentRegistry.global();
	const hub = new AgentHubOverlayComponent({
		...createAgentHubRuntime({
			settings: Settings.isolated(),
			registry,
			sessionFile: rootFile,
			storage: roots.storage,
		}),
		observers: new SessionObserverRegistry(),
		hubKeys: [],
		onDone: () => {},
		requestRender: () => {},
		irc: new IrcBus(registry),
		sessionFile: rootFile,
	});
	try {
		await hub.persistedSubagentsReady;
		const text = Bun.stripANSI(hub.render(120).join("\n"));
		return ids.filter(id => text.includes(id));
	} finally {
		hub.dispose();
	}
}

/** A session-header line, the record a fork's copy keeps and a separately created transcript does not. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-26T00:00:00.000Z", cwd: "/" })}\n`;
}

/**
 * A whole worker transcript: the header a fork's copy keeps, and the records that make it a finished spawn
 * rather than one still starting. A scan registers an agent for this; a header on its own it reads as a spawn
 * that never wrote anything and leaves alone.
 */
function transcript(id: string): string {
	const at = "2026-12-26T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, timestamp: at, cwd: "/" },
		{ type: "session_init", id: "start", parentId: null, timestamp: at, agent: "task", task: `Work ${id}` },
		{ type: "message", id: "u1", parentId: "start", timestamp: at, message: { role: "user", content: id } },
	]
		.map(record => JSON.stringify(record))
		.join("\n")}\n`;
}

/** Every agent the process-global registry holds, the main session apart. */
function registryAgents(): string[] {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.id !== MAIN_AGENT_ID)
		.map(ref => ref.id);
}

const IDS = ["LeftParked", "LeftNested", "HereIdle", "Memory"] as const;

/** The four agents of `agent-hub-session-scope.test.ts`'s fixture: two of the root left behind, two of this one. */
function registerFixture(roots: Roots): void {
	const registry = AgentRegistry.global();
	registry.register({
		id: "LeftParked",
		displayName: "LeftParked",
		kind: "sub",
		session: null,
		status: "parked",
		sessionFile: roots.worker(roots.left, "LeftParked"),
	});
	registry.register({
		id: "LeftNested",
		displayName: "LeftNested",
		kind: "sub",
		parentId: "LeftParked",
		session: null,
		status: "parked",
		sessionFile: roots.worker(roots.left, "LeftParked", "LeftNested"),
	});
	registry.register({
		id: "HereIdle",
		displayName: "HereIdle",
		kind: "sub",
		session: liveSession(0.25),
		status: "idle",
		sessionFile: roots.worker(roots.current, "HereIdle"),
	});
	registry.register({
		id: "Memory",
		displayName: "Memory",
		kind: "sub",
		session: liveSession(0.1),
		status: "idle",
	});
}

describe("the HUD agent count comes from the Agent Hub roster", () => {
	beforeAll(async () => {
		await initTheme();
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
	});

	it("counts the agents the hub lists for this root, not the ones the root left behind keeps in the registry", async () => {
		using dir = TempDir.createSync("@omp-hud-count-roster-");
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const roots = await writeRoots(dir);
		registerFixture(roots);
		const started = await startOn(roots, roots.current);
		try {
			const roster = await hubRoster(roots, roots.current, IDS);
			expect({
				// What the registry holds: the agents of the root left behind are still in it.
				registry: registryAgents().sort(),
				// What the hub can show for this root.
				roster,
				// What the HUD claims.
				label: hoverLabel(started.agentsSegment()),
			}).toEqual({
				registry: [...IDS].sort(),
				roster: ["HereIdle", "Memory"],
				label: `No agents running · ${2} in this session`,
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	it("counts no agent as running that the hub cannot show", async () => {
		using dir = TempDir.createSync("@omp-hud-count-running-");
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const roots = await writeRoots(dir);
		AgentRegistry.global().register({
			id: "LeftRunning",
			displayName: "LeftRunning",
			kind: "sub",
			session: liveSession(0.5),
			status: "running",
			sessionFile: roots.worker(roots.left, "LeftRunning"),
		});
		const started = await startOn(roots, roots.current);
		try {
			const roster = await hubRoster(roots, roots.current, ["LeftRunning"]);
			expect({
				registry: registryAgents(),
				roster,
				// The resumed root's own agents are not read yet, so the control that loads them stays; what it
				// must not say is that an agent runs here. The row above is the control that this reads a label
				// and not an absent segment: there the same call finds a count.
				label: hoverLabel(started.agentsSegment()),
			}).toEqual({
				registry: ["LeftRunning"],
				roster: [],
				label: "No agents running · open the hub to load this session's agents",
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	it("keeps a collab guest's mirrored roster whole, as the hub does", async () => {
		// This pins the rule's guest clause and the wiring that reaches it. For a real guest today the clause
		// changes nothing, because mirrored refs are registered with no transcript of their own (`collab/guest.ts`)
		// and the rule's first clause admits those whatever the root; it decides the day a mirrored ref carries
		// one. The fixture gives the mirrored refs transcripts, so dropping either the clause or the `remote`
		// the badge sync passes is visible here.
		using dir = TempDir.createSync("@omp-hud-count-guest-");
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const roots = await writeRoots(dir);
		registerFixture(roots);
		const started = await startOn(roots, roots.current);
		try {
			const local = hoverLabel(started.agentsSegment());
			started.mode.setCollabGuest({
				agentRegistry: AgentRegistry.global(),
				hubRemote: { chat: () => {}, kill: () => {}, revive: () => {}, readTranscript: async () => null },
			} as never);
			const guest = hoverLabel(started.agentsSegment());
			started.mode.setCollabGuest(undefined);
			expect({
				local,
				guest,
				hubScopesForGuest:
					createAgentHubRuntime({
						registry: AgentRegistry.global(),
						sessionFile: roots.current,
						remote: {} as never,
					}).inSession !== undefined,
			}).toEqual({
				local: `No agents running · ${2} in this session`,
				guest: `No agents running · ${4} in this session`,
				hubScopesForGuest: false,
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	it("counts the workers a fork copied into this root, once the hub's scan has proven the copies", async () => {
		using dir = TempDir.createSync("@omp-hud-count-copied-");
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const roots = await writeRoots(dir);
		const copies = ["LeftIdle", "LeftAborted"];
		for (const name of copies) await roots.storage.writeText(roots.worker(roots.left, name), header(`left-${name}`));
		await copyArtifactsUnderLease(roots.storage, roots.left, roots.current);
		const registry = AgentRegistry.global();
		registry.register({
			id: "LeftIdle",
			displayName: "LeftIdle",
			kind: "sub",
			session: liveSession(0.2),
			status: "idle",
			sessionFile: roots.worker(roots.left, "LeftIdle"),
		});
		registry.register({
			id: "LeftAborted",
			displayName: "LeftAborted",
			kind: "sub",
			session: null,
			status: "aborted",
			sessionFile: roots.worker(roots.left, "LeftAborted"),
		});
		const started = await startOn(roots, roots.current);
		try {
			// Their transcripts still name the root they were copied from, so neither view can place them
			// until the scan compares the two transcripts' header ids. The hub's scan records that proof, and
			// the HUD must read it: the fact outlives the hub that found it.
			const before = hoverLabel(started.agentsSegment());
			const roster = await hubRoster(roots, roots.current, copies);
			expect({ before, roster, after: hoverLabel(started.agentsSegment()) }).toEqual({
				before: "No agents running · open the hub to load this session's agents",
				roster: copies,
				after: `No agents running · ${2} in this session`,
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	/** A worker of the root left behind, idle, whose transcript a fork copied into the open root; no scan yet. */
	async function provenCopy(dir: TempDir, id: string): Promise<{ roots: Roots; ref: AgentRef }> {
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const roots = await writeRoots(dir);
		await roots.storage.writeText(roots.worker(roots.left, id), header(`left-${id}`));
		await copyArtifactsUnderLease(roots.storage, roots.left, roots.current);
		const ref = AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: liveSession(0.2),
			status: "idle",
			sessionFile: roots.worker(roots.left, id),
		});
		return { roots, ref };
	}

	it("drops a proven fork copy once the registry hands its ref an unrelated transcript", async () => {
		using dir = TempDir.createSync("@omp-hud-count-repoint-");
		const { roots, ref } = await provenCopy(dir, "Copied");
		const started = await startOn(roots, roots.current);
		try {
			const proven = await hubRoster(roots, roots.current, ["Copied"]);
			const afterProof = hoverLabel(started.agentsSegment());
			// A ref is a handle, the journal is the identity: `attachSession` can point the same ref at a
			// transcript no scan ever compared. The proof belongs to the journal that was compared, so it must
			// not speak for whatever the ref holds later.
			const elsewhere = path.join(roots.cwd, "elsewhere.jsonl");
			await roots.storage.writeText(elsewhere, header("elsewhere"));
			AgentRegistry.global().attachSession("Copied", liveSession(0.4) as never, elsewhere, ref);
			expect({
				proven,
				afterProof,
				roster: await hubRoster(roots, roots.current, ["Copied"]),
				label: hoverLabel(started.agentsSegment()),
			}).toEqual({
				proven: ["Copied"],
				afterProof: `No agents running · ${1} in this session`,
				roster: [],
				label: "No agents running · open the hub to load this session's agents",
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	it("keeps a proven fork copy as this session's history and never as its running work", async () => {
		using dir = TempDir.createSync("@omp-hud-count-live-");
		const { roots, ref } = await provenCopy(dir, "Shared");
		const started = await startOn(roots, roots.current);
		try {
			const proven = await hubRoster(roots, roots.current, ["Shared"]);
			// The session the copy came from runs that worker again, on its own journal. The copy makes its
			// history inspectable here; the run belongs to the session holding the journal, so this session
			// neither counts it as running nor lists its id.
			AgentRegistry.global().attachSession(
				"Shared",
				liveSession(0.5) as never,
				roots.worker(roots.left, "Shared"),
				ref,
			);
			AgentRegistry.global().setStatus("Shared", "running", ref);
			const label = hoverLabel(started.agentsSegment());
			expect({ proven, label, running: started.mode.statusLine.subagentCount }).toEqual({
				proven: ["Shared"],
				label: `No agents running · ${1} in this session`,
				running: 0,
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	it("leaves a copy whose source is running out of both views, and recovers it once the source lets go", async () => {
		// The scan proves a copy only for an idle or killed source (`persisted-agents.ts`, `onCopiedRef`), so
		// while the source session has the worker running its copy is in neither the hub's roster nor the HUD's
		// count. That omission is the hub's roster policy and it is temporary: once the source lets the worker
		// go, the next scan registers the fork's own journal, and both views gain it together. The source
		// transcript is a whole one, so the scan has a spawn to register; a header on its own reads as a spawn
		// that never wrote and would keep the copy out for a reason this row is not about.
		using dir = TempDir.createSync("@omp-hud-count-busy-source-");
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const roots = await writeRoots(dir);
		await roots.storage.writeText(roots.worker(roots.left, "Busy"), transcript("left-Busy"));
		await copyArtifactsUnderLease(roots.storage, roots.left, roots.current);
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id: "Busy",
			displayName: "Busy",
			kind: "sub",
			session: liveSession(0.3),
			status: "running",
			sessionFile: roots.worker(roots.left, "Busy"),
		});
		const started = await startOn(roots, roots.current);
		try {
			const scanned = await hubRoster(roots, roots.current, ["Busy"]);
			const whileRunning = hoverLabel(started.agentsSegment());
			const runningThen = started.mode.statusLine.subagentCount;
			// The source session lets the worker go, and the hub is opened again.
			registry.detachSession("Busy", ref);
			registry.setStatus("Busy", "parked", ref);
			const released = await hubRoster(roots, roots.current, ["Busy"]);
			expect({
				scanned,
				whileRunning,
				runningThen,
				released,
				afterRelease: hoverLabel(started.agentsSegment()),
				runningAfter: started.mode.statusLine.subagentCount,
			}).toEqual({
				scanned: [],
				whileRunning: "No agents running · open the hub to load this session's agents",
				runningThen: 0,
				released: ["Busy"],
				afterRelease: `No agents running · ${1} in this session`,
				runningAfter: 0,
			});
		} finally {
			await started.close();
		}
	}, 60_000);

	it("records a fork copy against the journal compared, when the ref moves while the scan reads", async () => {
		// The narrowest window: the scan compares the source and the copy correctly, and the registry hands the
		// same ref another transcript before the comparison reports. A proof read from the ref at that moment
		// names a journal nobody compared, and the hub then shows that transcript as this session's, on this
		// open and every one after it. The move is an ordinary one, not a contrived interleave: `sdk.ts`'s
		// `onSessionFileChanged` repoints a ref on a session switch, `/new`, a fork, a `/move` and a sibling's
		// write, any of which can land while the scan's header reads are in flight. The scan reports the
		// journal it compared, so the move leaves nothing behind.
		using dir = TempDir.createSync("@omp-hud-count-raced-");
		const { roots, ref } = await provenCopy(dir, "Raced");
		const source = roots.worker(roots.left, "Raced");
		const elsewhere = path.join(roots.cwd, "elsewhere.jsonl");
		await roots.storage.writeText(elsewhere, header("elsewhere"));
		const read = sessionLoader.readSessionHeaderId;
		let moved = false;
		const spy = vi
			.spyOn(sessionLoader, "readSessionHeaderId")
			.mockImplementation(async (file: string, storage?: SessionStorageReads) => {
				const id = await read(file, storage);
				// The source's header is read and compared; the ref moves before the comparison reports.
				if (!moved && path.resolve(file) === path.resolve(source)) {
					moved = true;
					AgentRegistry.global().attachSession("Raced", liveSession(0.4) as never, elsewhere, ref);
				}
				return id;
			});
		const started = await startOn(roots, roots.current);
		try {
			const roster = await hubRoster(roots, roots.current, ["Raced"]);
			spy.mockRestore();
			// Read the recorded proof itself, not only what the views do with it: the rule must admit the
			// journal the scan compared and nothing the ref moved to.
			const rule = agentHubSessionFilter({ sessionFile: roots.current })!;
			expect({
				moved,
				held: AgentRegistry.global().get("Raced")?.sessionFile,
				roster,
				reopened: await hubRoster(roots, roots.current, ["Raced"]),
				label: hoverLabel(started.agentsSegment()),
				recorded: {
					compared: rule({ sessionFile: source } as never),
					moved: rule({ sessionFile: elsewhere } as never),
				},
			}).toEqual({
				moved: true,
				held: elsewhere,
				roster: [],
				reopened: [],
				label: "No agents running · open the hub to load this session's agents",
				recorded: { compared: true, moved: false },
			});
		} finally {
			spy.mockRestore();
			await started.close();
		}
	}, 60_000);
});
