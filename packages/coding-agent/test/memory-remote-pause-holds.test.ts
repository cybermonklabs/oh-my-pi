/**
 * The requests a memory backend sends: Mnemopi's remote completions and embeddings, which leave from its store worker,
 * its managed completions, and the work Hindsight's server does with models. `/pause` holds them, a closing session
 * ends the wait, and a project move, which waits for a session's memory while it holds the gate itself, gets them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { clearCustomApis } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState, type MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	answerRequests,
	type GateWait,
	HELD_MODEL,
	HELD_MODEL_REF,
	heldModelRegistry,
	observeGateWait,
} from "./helpers/pause-gate";

const FIXTURE = path.join(import.meta.dir, "fixtures", "pause-held-exit.ts");

interface SentRequest {
	path: string;
	paused: boolean;
}

let dir: TempDir;
let server: Bun.Server<undefined>;
let sent: SentRequest[];
/** Resolves with the first request of model work that reaches the server. */
let arrived: PromiseWithResolvers<void>;
let wait: GateWait;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
	dir = TempDir.createSync("@memory-remote-pause-");
	sent = [];
	arrived = Promise.withResolvers<void>();
	wait = observeGateWait();
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			sent.push({ path: pathname, paused: agentPauseGate.paused });
			// A bank's idempotent setup (PUT) and its reads (GET) ask the server for no model work.
			if (request.method === "POST") arrived.resolve();
			if (pathname.endsWith("/embeddings")) {
				const { input } = (await request.json()) as { input: string[] };
				return Response.json({ data: input.map(() => ({ embedding: [1, 2, 3] })) });
			}
			if (pathname.endsWith("/chat/completions"))
				return Response.json({ choices: [{ message: { content: "none" } }] });
			return Response.json({ success: true, results: [], items: [] });
		},
	});
});

afterEach(async () => {
	wait.restore();
	agentPauseGate.resume();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	server.stop(true);
	vi.restoreAllMocks();
	clearCustomApis();
	await dir.remove();
});

/** Resolves once a request parks on the gate; without a hold, once one reached the server instead. */
const heldOrSent = () => Promise.race([wait.parked, arrived.promise]);

const settingsWith = (overrides: Record<string, unknown>): Settings => {
	const settings = Settings.isolated(overrides);
	vi.spyOn(settings, "getAgentDir").mockReturnValue(dir.path());
	return settings;
};

async function openSession(settings: Settings, registry?: ModelRegistry): Promise<AgentSession> {
	let modelRegistry = registry;
	if (!modelRegistry) {
		const auth = await AuthStorage.create(":memory:");
		cleanups.push(() => auth.close());
		modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	}
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: HELD_MODEL, tools: [] } }),
		sessionManager: SessionManager.inMemory(dir.path()),
		settings,
		modelRegistry,
	});
	cleanups.push(() => session.dispose());
	return session;
}

async function startMnemopi(
	overrides: Record<string, unknown>,
	registry?: ModelRegistry,
): Promise<{ session: AgentSession; state: MnemopiSessionState }> {
	const settings = settingsWith({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("memory.db"),
		"mnemopi.autoRetain": false,
		...overrides,
	});
	const session = await openSession(settings, registry);
	await mnemopiBackend.start({
		session,
		settings,
		agentDir: dir.path(),
		modelRegistry: session.modelRegistry,
		taskDepth: 0,
	});
	const state = getMnemopiSessionState(session);
	if (!state) throw new Error("Expected a Mnemopi session state");
	await state.memory.flushExtractions();
	sent.length = 0;
	return { session, state };
}

const startRemoteMnemopi = () =>
	startMnemopi({
		"mnemopi.llmMode": "remote",
		"mnemopi.llmBaseUrl": `${server.url.origin}/v1`,
		"mnemopi.llmApiKey": "fake",
		"mnemopi.llmModel": "review-model",
		"mnemopi.embeddingModel": "openai/text-embedding-3-small",
		"mnemopi.embeddingApiUrl": `${server.url.origin}/v1`,
		"mnemopi.embeddingApiKey": "fake",
	});

/** Stores a memory, and resolves once the requests it asks for (its embedding, its facts) have ended. */
async function remember(state: MnemopiSessionState): Promise<void> {
	await state.memory.remember("Sam works at Globex.", { extract: true });
	await state.memory.flushExtractions();
}

describe("Mnemopi's remote completions and embeddings under /pause", () => {
	it("wait for the resume", async () => {
		const { state } = await startRemoteMnemopi();
		agentPauseGate.pause();
		const stored = remember(state);
		await heldOrSent();
		// The store itself is not paused: it answers, and nothing has left it.
		expect(await state.memory.get("missing")).toBeNull();
		expect(sent).toEqual([]);

		agentPauseGate.resume();
		await stored;
		// Held requests are released together; which one reaches the server first is not ordered.
		expect(sent.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: "/v1/chat/completions", paused: false },
			{ path: "/v1/embeddings", paused: false },
		]);
	});

	it("end unsent when the session closes, so the close does not wait for the resume", async () => {
		const { session, state } = await startRemoteMnemopi();
		agentPauseGate.pause();
		const stored = remember(state).catch(() => undefined);
		await heldOrSent();
		await session.dispose();
		await stored;
		agentPauseGate.resume();
		expect(sent).toEqual([]);
	});

	// The store worker keeps the process alive while it owes an answer, so a held request must not leave one owed.
	it("let the process end while still paused, once its session has closed", async () => {
		await using child = Bun.spawn([process.execPath, FIXTURE, dir.path(), `${server.url.origin}/v1`], {
			stdout: "pipe",
			stderr: "inherit",
		});
		const out = await new Response(child.stdout).text();
		expect({ out, exitCode: await child.exited }).toEqual({ out: "held\nclosed\n", exitCode: 0 });
		expect(sent).toEqual([]);
	}, 60_000);

	it("end unsent when the memory closes", async () => {
		const { state } = await startRemoteMnemopi();
		agentPauseGate.pause();
		const stored = remember(state).catch(() => undefined);
		await heldOrSent();
		await state.dispose({ consolidate: false });
		await stored;
		agentPauseGate.resume();
		expect(sent).toEqual([]);
	});

	it("still go out from a closing session when nothing is paused", async () => {
		const { session, state } = await startRemoteMnemopi();
		await state.memory.remember("Sam works at Globex.", { extract: true });
		await session.dispose();
		expect(sent.map(request => request.path).sort()).toEqual(["/v1/chat/completions", "/v1/embeddings"]);
	});
});

describe("a prompt's memory recall under /pause", () => {
	it("keeps its time limit for after the resume, and then still recalls by meaning", async () => {
		const { state } = await startRemoteMnemopi();
		await remember(state);
		sent.length = 0;
		const timeout = vi.spyOn(AbortSignal, "timeout");
		agentPauseGate.pause();
		const recalled = state.recallForContext("where does Sam work");
		await heldOrSent();
		expect(timeout).not.toHaveBeenCalled();
		expect(sent).toEqual([]);

		agentPauseGate.resume();
		expect(await recalled).toContain("Sam works at Globex.");
		expect(sent).toEqual([{ path: "/v1/embeddings", paused: false }]);
	});

	it("ends unsent when its turn is cancelled", async () => {
		const { state } = await startRemoteMnemopi();
		const turn = new AbortController();
		agentPauseGate.pause();
		const recalled = state.recallForContext("where does Sam work", turn.signal);
		await heldOrSent();
		turn.abort(new Error("turn cancelled"));
		expect(await recalled).toBeUndefined();
		agentPauseGate.resume();
		// A round trip through the store: what it would have sent by now has left it.
		await state.memory.flushExtractions();
		expect(sent).toEqual([]);
	});
});

describe("Mnemopi's managed completions under /pause", () => {
	const startManagedMnemopi = () =>
		startMnemopi(
			{
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "smol",
				modelRoles: { memory: HELD_MODEL_REF },
				"retry.fallbackChains": { memory: [] },
			},
			heldModelRegistry(),
		);

	it("wait for the resume", async () => {
		const requests = answerRequests("none");
		const { state } = await startManagedMnemopi();
		agentPauseGate.pause();
		const stored = remember(state);
		await Promise.race([wait.parked, stored]);
		expect(requests).toEqual([]);

		agentPauseGate.resume();
		await stored;
		expect(requests).toEqual([false]);
	});

	it("end unsent when the memory closes", async () => {
		const requests = answerRequests("none");
		const { state } = await startManagedMnemopi();
		agentPauseGate.pause();
		const stored = remember(state).catch(() => undefined);
		await Promise.race([wait.parked, stored]);
		await state.dispose({ consolidate: false });
		await stored;
		agentPauseGate.resume();
		expect(requests).toEqual([]);
	});
});

describe("Hindsight's model work under /pause", () => {
	const client = () => new HindsightApi({ baseUrl: server.url.origin });

	async function startHindsight(): Promise<{ session: AgentSession; state: HindsightSessionState }> {
		const settings = settingsWith({
			"memory.backend": "hindsight",
			"hindsight.apiUrl": server.url.origin,
			"hindsight.bankId": "review",
			"hindsight.autoRecall": false,
			"hindsight.autoRetain": false,
			"hindsight.mentalModelsEnabled": false,
		});
		const session = await openSession(settings);
		await hindsightBackend.start({
			session,
			settings,
			agentDir: dir.path(),
			modelRegistry: session.modelRegistry,
			taskDepth: 0,
		});
		const state = session.getHindsightSessionState();
		if (!state) throw new Error("Expected a Hindsight session state");
		return { session, state };
	}
	const retains = () => sent.filter(request => request.path.endsWith("/memories"));

	it("holds a queued retain until the resume", async () => {
		const { state } = await startHindsight();
		await state.enqueueRetain("call", [{ content: "A retained fact queued before the pause" }]);
		agentPauseGate.pause();
		const flushed = state.flushRetainQueue();
		await heldOrSent();
		expect(retains()).toEqual([]);

		agentPauseGate.resume();
		await flushed;
		expect(retains().map(request => request.paused)).toEqual([false]);
	});

	it("holds reflect and recall until the resume", async () => {
		agentPauseGate.pause();
		const reflected = client().reflect("review", "What should I do next?");
		const recalled = client().recall("review", "next steps");
		await heldOrSent();
		expect(sent).toEqual([]);

		agentPauseGate.resume();
		await Promise.all([reflected, recalled]);
		expect(sent.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: "/v1/default/banks/review/memories/recall", paused: false },
			{ path: "/v1/default/banks/review/reflect", paused: false },
		]);
	});

	it("starts a held request's deadline as it is sent", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		agentPauseGate.pause();
		const recalled = client().recall("review", "next steps");
		await heldOrSent();
		expect(timeout).not.toHaveBeenCalled();

		agentPauseGate.resume();
		expect(await recalled).toMatchObject({ results: [] });
		expect(timeout).toHaveBeenCalledTimes(1);
	});

	it("ends a held recall unsent when its caller cancels it", async () => {
		const turn = new AbortController();
		agentPauseGate.pause();
		const recalled = client().recall("review", "next steps", { signal: turn.signal });
		await heldOrSent();
		turn.abort(new Error("turn cancelled"));
		await expect(recalled).rejects.toThrow("turn cancelled");
		agentPauseGate.resume();
		expect(sent).toEqual([]);
	});

	it("ends a held retain unsent when the session closes, and keeps it for the next session", async () => {
		const { session, state } = await startHindsight();
		await state.enqueueRetain("call", [{ content: "A retained fact queued before the pause" }]);
		agentPauseGate.pause();
		const flushed = state.flushRetainQueue();
		await heldOrSent();
		await session.dispose();
		await flushed;
		agentPauseGate.resume();
		expect(retains()).toEqual([]);

		await (await startHindsight()).state.flushRetainQueue();
		expect(retains()).toHaveLength(1);
	});

	it("still sends a closing session's retain when nothing is paused", async () => {
		const { session, state } = await startHindsight();
		await state.enqueueRetain("call", [{ content: "The last fact of the session" }]);
		await session.dispose();
		expect(retains()).toEqual([{ path: "/v1/default/banks/review/memories", paused: false }]);
	});

	// Reads and the bank's idempotent setup ask the server for no model work.
	it("holds no read and no bank setup", async () => {
		agentPauseGate.pause();
		await client().createBank("review");
		await client().listMentalModels("review");
		expect(sent.map(request => request.path)).toEqual([
			"/v1/default/banks/review",
			"/v1/default/banks/review/mental-models",
		]);
	});

	// A project move holds the gate while it waits for each session's memory to flush: holding that flush would leave
	// each waiting for the other.
	it("sends what a project move waits for, also when /pause already held it", async () => {
		const { state } = await startHindsight();
		await state.enqueueRetain("call", [{ content: "Queued before the pause" }]);
		agentPauseGate.pause();
		const flushed = state.flushRetainQueue();
		await heldOrSent();
		const release = agentPauseGate.hold();
		try {
			await flushed;
			await state.enqueueRetain("call-2", [{ content: "Queued while the project moves" }]);
			await state.flushRetainQueue();
			expect(retains()).toHaveLength(2);
		} finally {
			release();
		}
		await state.enqueueRetain("call-3", [{ content: "Queued after the move, still paused" }]);
		wait.restore();
		wait = observeGateWait();
		const held = state.flushRetainQueue();
		await wait.parked;
		expect(retains()).toHaveLength(2);
		agentPauseGate.resume();
		await held;
		expect(retains()).toHaveLength(3);
	});
});
