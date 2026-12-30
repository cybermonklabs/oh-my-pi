/**
 * Contract: a guest sees and reaches only the shared session and the agents
 * that belong to it. One process can hold several sessions, and all their
 * agents are in one registry: the guest of the first session gets no list
 * entry, transcript, progress frame or control for an agent of the second, on a
 * view link as on a full one, and its answer for such an agent's id is the one
 * for an id nobody has.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type AgentRef, AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { type AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	defer,
	hostContext,
	joinRawGuest,
	runDeferred,
	sessionHeader,
	startHost,
	until,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const SHARED = "session-shared";
const OTHER = "session-other";

let dir: TempDir;
let bus: EventBus;
/** What the live agents of the test were asked to do. */
let calls: string[];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
	dir = TempDir.createSync("@omp-collab-scope-");
	defer(() => dir.removeSync());
	bus = new EventBus();
	calls = [];
});

afterEach(async () => {
	await runDeferred();
	uninstallInMemoryRelay();
	AgentRegistry.resetGlobalForTests();
});

const transcriptOf = (id: string) => `${JSON.stringify({ type: "message", content: `text of ${id}` })}\n`;
const sessionFileOf = (sessionId: string) => dir.join("sessions", `${sessionId}.jsonl`);
const childFileOf = (sessionId: string, id: string) => dir.join("sessions", sessionId, `${id}.jsonl`);

function liveSession(id: string, sessionId: string): AgentSession {
	return {
		sessionManager: { getSessionId: () => sessionId },
		abort: async () => void calls.push(`abort ${id}`),
		prompt: async () => void calls.push(`prompt ${id}`),
		dispose: async () => {},
	} as unknown as AgentSession;
}

async function register(input: RegisterInput): Promise<AgentRef> {
	const { sessionFile, sessionStorage } = input;
	const text = transcriptOf(input.id);
	if (sessionFile) await (sessionStorage ? sessionStorage.writeText(sessionFile, text) : Bun.write(sessionFile, text));
	return AgentRegistry.global().register(input);
}

/** A session's own entry in the registry, as `createAgentSession` registers a top-level session. */
function registerMain(id: string, sessionId: string, saved = true): Promise<AgentRef> {
	return register({
		id,
		displayName: id,
		kind: "main",
		session: liveSession(id, sessionId),
		sessionFile: saved ? sessionFileOf(sessionId) : null,
	});
}

/** A subagent of the session `sessionId`, as the task tool registers it. */
function registerSub(id: string, sessionId: string, over: Partial<RegisterInput> = {}): Promise<AgentRef> {
	return register({
		id,
		displayName: id,
		kind: "sub",
		session: liveSession(id, `own-session-of-${id}`),
		sessionFile: childFileOf(sessionId, id),
		history: { rootSessionId: sessionId },
		...over,
	});
}

/** Host the session {@link SHARED}, kept in `storage`; `saved: false` shares one that has no file. */
function shareSession(saved = true, storage: SessionStorage = new FileSessionStorage()): Promise<CollabHost> {
	return startHost(
		hostContext(
			{
				sessionManager: {
					getSessionFile: () => (saved ? sessionFileOf(SHARED) : undefined),
					getStorage: () => storage,
				},
				subagentEventBus: bus,
			},
			{ header: sessionHeader(SHARED), entries: [] },
		),
	);
}

async function join(link: string) {
	const frames: CollabFrame[] = [];
	const guest = await joinRawGuest(link, { onFrame: frame => frames.push(frame) });
	await guest.expect("welcome");
	let reqId = 0;
	return {
		/** The ids of the newest list the guest received. */
		listed(): string[] {
			const last = frames.findLast(frame => frame.t === "welcome" || frame.t === "agents");
			return last && "agents" in last ? last.agents.map(agent => agent.id).sort() : [];
		},
		busIds: () =>
			frames.flatMap(frame => {
				if (frame.t !== "bus") return [];
				const data = frame.data as { id?: string; progress?: { id: string } };
				return [data.progress?.id ?? data.id];
			}),
		async read(agentId: string) {
			guest.send({ t: "fetch-transcript", reqId: ++reqId, agentId, fromByte: 0 });
			const { text, newSize, error } = await guest.expect("transcript");
			return { text, newSize, error };
		},
		async command(cmd: "chat" | "revive", agentId: string): Promise<string> {
			guest.send({ t: "agent-cmd", cmd, agentId, text: "hello" });
			return (await guest.expect("error")).message;
		},
		send: guest.send,
	};
}

const NOT_AVAILABLE = { text: "", newSize: 0, error: "no transcript available" };
const read = (id: string) => ({
	text: transcriptOf(id),
	newSize: Buffer.byteLength(transcriptOf(id)),
	error: undefined,
});

describe.each(["view", "full"] as const)("a guest on a %s link", kind => {
	const linkOf = (host: CollabHost) => (kind === "view" ? host.viewLink : host.link);

	it("lists and reads the shared session and its subagents, and nothing of the other session", async () => {
		await registerMain("Main", SHARED);
		await registerSub("Mine", SHARED);
		await registerSub("Mine.Nested", SHARED, {
			parentId: "Mine",
			sessionFile: childFileOf(`${SHARED}/Mine`, "Nested"),
		});
		await registerMain("OtherMain", OTHER);
		await registerSub("Theirs", OTHER);
		const guest = await join(linkOf(await shareSession()));

		expect(guest.listed()).toEqual(["Main", "Mine", "Mine.Nested"]);
		for (const id of ["Main", "Mine", "Mine.Nested"]) expect(await guest.read(id)).toEqual(read(id));
		for (const id of ["OtherMain", "Theirs", "Nobody"]) expect(await guest.read(id)).toEqual(NOT_AVAILABLE);
	});

	it("keeps to that for an agent that starts later and for a parked one", async () => {
		await registerMain("Main", SHARED);
		await registerMain("OtherMain", OTHER);
		const guest = await join(linkOf(await shareSession()));
		const parked = { session: null, status: "parked" } as const;
		await registerSub("TheirsLater", OTHER);
		await registerSub("TheirsParked", OTHER, parked);
		await registerSub("MineLater", SHARED);
		await registerSub("MineParked", SHARED, parked);

		await until(() => guest.listed().includes("MineParked"), "the guest never got the new list");
		expect(guest.listed()).toEqual(["Main", "MineLater", "MineParked"]);
		for (const id of ["MineLater", "MineParked"]) expect(await guest.read(id)).toEqual(read(id));
		for (const id of ["TheirsLater", "TheirsParked"]) expect(await guest.read(id)).toEqual(NOT_AVAILABLE);
	});

	it("places an agent without a recorded root by its transcript, and refuses one that nothing places", async () => {
		await registerMain("Main", SHARED);
		const noRoot = { session: null, history: undefined };
		await registerSub("MineByFile", SHARED, noRoot);
		await registerSub("TheirsByFile", OTHER, noRoot);
		await registerSub("Unplaced", SHARED, { ...noRoot, sessionFile: null });
		const guest = await join(linkOf(await shareSession()));

		expect(guest.listed()).toEqual(["Main", "MineByFile"]);
		expect(await guest.read("TheirsByFile")).toEqual(NOT_AVAILABLE);
	});

	it("keeps to the store of the shared session where another holds the same paths or a copy of that session", async () => {
		const own = { sessionStorage: new MemorySessionStorage() };
		const backup = { sessionStorage: new MemorySessionStorage() };
		await registerSub("Mine", SHARED, own);
		await registerSub("MineByFile", SHARED, { ...own, history: undefined });
		await registerSub("Copied", SHARED, backup);
		await registerSub("CopiedByFile", SHARED, { ...backup, history: undefined });
		await registerSub("OnDisk", SHARED);
		const guest = await join(linkOf(await shareSession(true, own.sessionStorage)));

		expect(guest.listed()).toEqual(["Mine", "MineByFile"]);
		for (const id of ["Mine", "MineByFile"]) expect(await guest.read(id)).toEqual(read(id));
		for (const id of ["Copied", "CopiedByFile", "OnDisk"]) expect(await guest.read(id)).toEqual(NOT_AVAILABLE);
	});

	it("keeps to that when the shared session has no file", async () => {
		await registerMain("Main", SHARED, false);
		await registerSub("Mine", SHARED, { sessionFile: null });
		// Such a session holds its entries in memory; its subagents write to a temporary folder in the default store.
		await registerSub("MineOnDisk", SHARED);
		await registerMain("OtherMain", OTHER);
		await registerMain("OtherUnsaved", "session-other-unsaved", false);
		await registerSub("Theirs", OTHER);
		const guest = await join(linkOf(await shareSession(false, new MemorySessionStorage())));

		expect(guest.listed()).toEqual(["Main", "Mine", "MineOnDisk"]);
		expect(await guest.read("MineOnDisk")).toEqual(read("MineOnDisk"));
		for (const id of ["OtherMain", "Theirs"]) expect(await guest.read(id)).toEqual(NOT_AVAILABLE);
	});

	it.each(["a new session", "a switch to a saved one"])(
		"reads the transcript the main session writes now after %s, not the one it left",
		async change => {
			const saved = async (manager: SessionManager, content: string): Promise<void> => {
				manager.appendMessage({ role: "user", content, timestamp: 1 });
				await manager.ensureOnDisk();
				await manager.flush();
			};
			const authStorage = createInMemoryAuthStorage();
			defer(() => authStorage.close());
			const manager = SessionManager.create(dir.path(), dir.join("sessions"));
			const { session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
				sessionManager: manager,
				settings: Settings.isolated(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				toolNames: [],
				enableMCP: false,
				enableLsp: false,
			});
			defer(() => session.dispose());
			await saved(manager, "left behind");
			if (change === "a new session") {
				expect(await session.newSession()).toBe(true);
			} else {
				const other = SessionManager.create(dir.path(), dir.join("sessions"));
				await saved(other, "saved before");
				await other.close();
				expect(await session.switchSession(other.getSessionFile()!)).toBe(true);
			}
			await saved(manager, "shared now");
			const guest = await join(linkOf(await startHost(hostContext({ session, sessionManager: manager }))));

			const { text } = await guest.read("Main");
			expect({ left: text.includes("left behind"), shared: text.includes("shared now") }).toEqual({
				left: false,
				shared: true,
			});
			expect(AgentRegistry.global().get("Main")?.sessionFile).toBe(manager.getSessionFile()!);
		},
	);

	it("gets the progress of the shared session's subagents only", async () => {
		await registerSub("Theirs", OTHER);
		await registerSub("Mine", SHARED);
		const guest = await join(linkOf(await shareSession()));
		const started = (sessionId: string, id: string) =>
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id,
				agent: "task",
				status: "started",
				index: 0,
				sessionFile: childFileOf(sessionId, id),
			});
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { index: 0, agent: "task", progress: { id: "Theirs" } });
		// A run announces itself before its agent registers.
		started(OTHER, "TheirsStarting");
		started(SHARED, "MineStarting");
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { index: 0, agent: "task", progress: { id: "Mine" } });

		await until(() => guest.busIds().includes("Mine"), "the guest never got its own subagent's progress");
		expect(guest.busIds()).toEqual(["MineStarting", "Mine"]);
	});
});

it("a writing guest is told when an agent's session refuses its message", async () => {
	await registerSub("Mine", SHARED, {
		session: {
			...liveSession("Mine", "own-session-of-Mine"),
			prompt: async (_text: string, options?: { throwOnDrop?: boolean }) => {
				if (options?.throwOnDrop) throw new PromptDroppedError();
				return true;
			},
		} as unknown as AgentSession,
	});
	const guest = await join((await shareSession()).link);

	const answer = await Promise.race([guest.command("chat", "Mine"), Bun.sleep(2_000).then(() => "no answer")]);
	expect(answer).toContain("agent Mine: ");
	expect(answer).toContain("Prompt dropped");
});

it("a writing guest reaches no agent of the other session, and cannot tell it from an unknown id", async () => {
	await registerMain("Main", SHARED);
	await registerSub("Mine", SHARED);
	const theirs = await registerSub("Theirs", OTHER);
	await registerSub("TheirAdvisor", OTHER, { kind: "advisor" });
	const guest = await join((await shareSession()).link);

	for (const cmd of ["chat", "revive"] as const) {
		const unknown = (await guest.command(cmd, "Nobody")).replaceAll("Nobody", "<id>");
		for (const id of ["Theirs", "TheirAdvisor"]) {
			expect((await guest.command(cmd, id)).replaceAll(id, "<id>")).toBe(unknown);
		}
	}
	// A kill of an unknown id is not answered; the shared session's own agent shows that kills are served.
	guest.send({ t: "agent-cmd", cmd: "kill", agentId: "Theirs" });
	guest.send({ t: "agent-cmd", cmd: "kill", agentId: "Mine" });
	await until(() => AgentRegistry.global().get("Mine")?.status === "aborted", "the guest's own agent was not stopped");
	expect(calls).toEqual(["abort Mine"]);
	expect(AgentRegistry.global().get("Theirs")).toBe(theirs);
	expect(theirs.status).toBe("running");
});
