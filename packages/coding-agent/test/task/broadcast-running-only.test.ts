/**
 * A broadcast (`agent://all`) reaches only the agents that run a turn when it is sent, and it starts none. Real
 * subagents run on a scripted model. Main ends each in one way a parent ends one, or one stops while its broadcast
 * leg is on its way. None of the ended subagents receives the broadcast or starts a turn for it, the broadcast names
 * each peer it left out with the reason, and it does not fail for them. A running subagent still gets the broadcast,
 * and a direct message still resumes an idle subagent and revives a parked one.
 */
import { afterEach, beforeEach, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { CoordinationDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";

setDefaultTimeout(30_000);

const MAIN = "Main";
const BROADCAST = "Everyone: post one status line.";
const DIRECT = "Direct: post one status line.";
const HOLD = "Hold this turn.";
const REPORT = "REPORT: done.";
/** A model call that stays in flight until its run is aborted. */
const HELD: MockResponse = { delayMs: 120_000, content: ["late"] };
/** The stop refusal's words: a broadcast leg whose recipient stopped running after the broadcast chose it. */
const STOPPED = "stopped running before the broadcast reached it";
/** The report's line for each reason a recipient stopped running after the roster read, before its names. */
const SKIPPED_LINES = {
	parked: "Not sent to 1 parked peer(s), because they parked before the broadcast reached them",
	stopped: "Not sent to 1 stopped peer(s), because they were stopped before the broadcast reached them",
	removed: "Not sent to 1 removed peer(s), because their records were removed before the broadcast reached them",
} as const;
const MOCK_API_SOURCE = "test/broadcast-running-only";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const AGENT: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read"],
	source: "bundled",
};

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let manager: AsyncJobManager;
/** Teardown registered by spawns, run before the globals reset. */
const cleanups: Array<() => void> = [];

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-broadcast-running-only-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	manager = new AsyncJobManager({ maxRunningJobs: 8 });
	AsyncJobManager.setInstance(manager);
	const unregisterSink = manager.registerDeliverySink(MAIN, () => {});
	cleanups.push(unregisterSink);
	AgentRegistry.global().register({ id: MAIN, displayName: "Main", kind: "main", session: null });
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await manager.dispose({ timeoutMs: 1_000 });
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** Text of the newest non-assistant message the model sees. */
function latestInput(context: Context): string {
	const message = context.messages.findLast(candidate => candidate.role !== "assistant");
	const content = message?.content as unknown;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("");
}

interface Subagent {
	id: string;
	/** Settles when the subagent's run returns or fails. */
	run: Promise<unknown>;
	/** Aborts the run, as a cancel of the job that runs it (`proc://<id>/kill`) does. */
	abort: AbortController;
	/** From now on, hold each model call in flight that carries neither the broadcast nor the direct message. */
	hold(): void;
	/** Model calls made so far. */
	calls(): number;
	/** Settles when the subagent has made `n` model calls. */
	called(n: number): Promise<void>;
	/** Model calls whose newest input carries `text`. */
	callsWith(text: string): number;
}

/**
 * Starts a subagent run on its own scripted model: it reports at once, or holds its first call in flight with
 * `holdFirst`. A call that carries the broadcast or the direct message is answered at once, so a turn either starts
 * ends inside the test.
 */
async function spawn(id: string, options: { holdFirst?: boolean } = {}): Promise<Subagent> {
	const cwd = path.join(root, "home", "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let holding = options.holdFirst === true;
	const inputs: string[] = [];
	const waiters: Array<{ n: number; resolve: () => void }> = [];
	const mock = createMockModel({
		handler: async context => {
			const input = latestInput(context);
			inputs.push(input);
			for (const waiter of waiters.filter(entry => entry.n <= inputs.length)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve();
			}
			const news = input.includes(BROADCAST) || input.includes(DIRECT);
			if (holding && !news) return HELD;
			return { content: [news ? "STATUS" : REPORT] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const abort = new AbortController();
	cleanups.push(
		() => abort.abort(),
		() => authStorage.close(),
	);
	const run = runSubprocess({
		cwd,
		artifactsDir,
		agent: AGENT,
		task: "report",
		index: 0,
		id,
		parentAgentId: MAIN,
		asyncJobManager: manager,
		modelOverride: "mock/mock-model",
		authStorage,
		modelRegistry,
		signal: abort.signal,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		}),
		enableLsp: false,
		enableMCP: false,
		enableIrc: true,
	}).catch(() => undefined);
	return {
		id,
		run,
		abort,
		hold: () => {
			holding = true;
		},
		calls: () => inputs.length,
		called: n => {
			if (inputs.length >= n) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ n, resolve });
			return promise;
		},
		callsWith: text => inputs.filter(input => input.includes(text)).length,
	};
}

/**
 * Waits until `id` runs no turn and holds no IRC record a turn could still take (its idle delivery window included):
 * a turn that never starts sends no event to await. An agent with no live session runs nothing.
 */
async function quiet(id: string): Promise<void> {
	for (;;) {
		const handle = AgentRegistry.global().get(id)?.session;
		if (!handle) return;
		const session = localSession(handle);
		await session.waitForIdle();
		await setImmediate();
		if (!session.isStreaming && !session.ircWakesPending) return;
	}
}

/** Spawns `id`, lets its first run finish, then resumes it with a direct message whose turn is held: it runs a turn. */
async function holdRunning(id: string): Promise<{ agent: Subagent; session: AgentSession }> {
	const registry = AgentRegistry.global();
	const agent = await spawn(id);
	await agent.run;
	agent.hold();
	const resumed = agent.called(agent.calls() + 1);
	const direct = await executeSend({ registry, senderId: MAIN }, { to: id, message: HOLD });
	expect(direct.details?.receipts).toEqual([{ to: id, outcome: "woken" }]);
	await resumed;
	const ref = registry.get(id);
	expect(ref && registry.isRunning(ref)).toBe(true);
	return { agent, session: localSession(ref?.session) };
}

/** Counts the `irc_message` events of `session` that carry the broadcast into `seen[id]`; returns the unsubscribe. */
function countBroadcasts(session: AgentSession, seen: Map<string, number>, id: string): () => void {
	seen.set(id, 0);
	return session.subscribe(event => {
		if (event.type === "irc_message" && JSON.stringify(event.message.details).includes(BROADCAST)) {
			seen.set(id, (seen.get(id) ?? 0) + 1);
		}
	});
}

function textOf(result: AgentToolResult<CoordinationDetails>): string {
	return result.content.find(part => part.type === "text")?.text ?? "";
}

it("a broadcast after Main ended its subagents starts none of them, names the idle ones, and reaches the running one", async () => {
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	// It finished: kept alive, idle.
	const finished = await spawn("Finished");
	await finished.run;
	// It finished, then the idle timer parked it.
	const parked = await spawn("Parked");
	await parked.run;
	await lifecycle.park("Parked");
	// It finished, then the Agent Hub killed it.
	const hubKilled = await spawn("HubKilled");
	await hubKilled.run;
	expect(await lifecycle.release("HubKilled", undefined, { tombstone: true })).toBe(true);
	// Its run was cancelled while it ran, as `proc://<id>/kill` cancels the job that runs it.
	const cancelled = await spawn("Cancelled", { holdFirst: true });
	await cancelled.called(1);
	cancelled.abort.abort();
	await cancelled.run;
	await quiet("Cancelled");
	// Still running: its first model call is held.
	const running = await spawn("Running", { holdFirst: true });
	await running.called(1);

	const ended = { Finished: finished, Parked: parked, HubKilled: hubKilled, Cancelled: cancelled };
	const statusAfterEnd = Object.fromEntries(
		Object.keys(ended).map(id => [id, registry.get(id)?.status ?? "unregistered"]),
	);
	const callsBefore = Object.fromEntries(Object.entries(ended).map(([id, agent]) => [id, agent.calls()]));
	const started = new Set<string>();
	const unsubscribe = registry.onChange(event => {
		if (event.type === "status_changed" && event.ref.status === "running") started.add(event.ref.id);
	});
	let result: AgentToolResult<CoordinationDetails>;
	try {
		result = await executeSend({ registry, senderId: MAIN }, { to: "all", message: BROADCAST });
		for (const id of Object.keys(ended)) await quiet(id);
	} finally {
		unsubscribe();
	}
	const receipts = result.details?.receipts ?? [];
	const idleLine = textOf(result)
		.split("\n")
		.find(line => line.startsWith("Not sent to"));
	const observed = Object.fromEntries(
		Object.entries(ended).map(([id, agent]) => [
			id,
			{
				statusAfterEnd: statusAfterEnd[id],
				addressed: receipts.find(receipt => receipt.to === id)?.outcome ?? "not addressed",
				started: started.has(id),
				namedAsIdle: idleLine?.includes(id) ?? false,
				newCalls: agent.calls() - callsBefore[id]!,
			},
		]),
	);
	const notReached = (status: string, namedAsIdle: boolean) => ({
		statusAfterEnd: status,
		addressed: "not addressed",
		started: false,
		namedAsIdle,
		newCalls: 0,
	});
	expect(observed).toEqual({
		Finished: notReached("idle", true),
		Parked: notReached("parked", false),
		HubKilled: notReached("aborted", false),
		Cancelled: notReached("idle", true),
	});
	expect(idleLine).toBe(
		"Not sent to 2 idle peer(s), because a broadcast starts no agent: Finished, Cancelled. To resume one, message it directly.",
	);
	expect({ isError: result.isError, receipts }).toEqual({
		isError: false,
		receipts: [{ to: "Running", outcome: "injected" }],
	});
	expect(registry.get("Running")?.status).toBe("running");
});

// Controls for the row above, with the same setup: a direct message from Main still resumes the subagent that finished
// (idle), and still revives the parked one; each takes a turn that reads the message.
it.each(["idle", "parked"] as const)("a direct message from Main still reaches a subagent that is %s", async state => {
	const registry = AgentRegistry.global();
	const agent = await spawn("Ended");
	await agent.run;
	if (state === "parked") await AgentLifecycleManager.global().park("Ended");
	expect(registry.get("Ended")?.status).toBe(state);
	const callsBefore = agent.calls();
	const result = await executeSend({ registry, senderId: MAIN }, { to: "Ended", message: DIRECT });
	expect(result.details?.receipts).toEqual([{ to: "Ended", outcome: state === "idle" ? "woken" : "revived" }]);
	await agent.called(callsBefore + 1);
	await quiet("Ended");
	expect(agent.callsWith(DIRECT)).toBe(1);
});

/**
 * A recipient that stops running after the roster read keeps its leg, and the bus refuses that leg: the Agent Hub kills
 * it (`aborted`), or kills it and its record is then removed (`unregistered`; the bus checks the stop before the lookup
 * that answers "Unknown agent"). The other recipient still receives, and the send does not fail. The report names the
 * stopped recipient on the line for its reason, with no hint to message it. Control: with no change both receive.
 */
it.each(["none", "aborted", "unregistered"] as const)(
	"a broadcast whose recipient stops after the roster read, change: %s",
	async change => {
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const staying = "StayingPeer";
		const stopping = "StoppingPeer";
		const seen = new Map<string, number>();
		const unsubscribes: Array<() => void> = [];
		try {
			for (const id of [staying, stopping]) {
				unsubscribes.push(countBroadcasts((await holdRunning(id)).session, seen, id));
			}
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			let selected = 0;
			vi.spyOn(bus, "send").mockImplementation(async message => {
				// The roster read chose the recipient; it stops before the bus delivers its leg.
				if (message.to === stopping && message.broadcast === true) {
					++selected;
					if (change !== "none")
						expect(await lifecycle.release(stopping, undefined, { tombstone: true })).toBe(true);
					if (change === "unregistered") expect(registry.unregister(stopping)).toBe(true);
				}
				return send(message);
			});
			const result = await executeSend({ registry, senderId: MAIN }, { to: "all", message: BROADCAST });
			const report = textOf(result);
			const line = change === "aborted" ? SKIPPED_LINES.stopped : SKIPPED_LINES.removed;
			expect({
				selected,
				isError: result.isError,
				receipts: result.details?.receipts,
				received: Object.fromEntries(seen),
				status: registry.get(stopping)?.status ?? "unregistered",
				named: change !== "none" && report.includes(`${line}: ${stopping}.`),
				hint: report.includes("message it directly"),
			}).toEqual({
				selected: 1,
				isError: false,
				receipts: [
					{ to: staying, outcome: "injected" },
					change === "none"
						? { to: stopping, outcome: "injected" }
						: {
								to: stopping,
								outcome: "failed",
								error: expect.stringContaining(STOPPED),
								stopReason: change === "aborted" ? "stopped" : "removed",
							},
				],
				received: { [staying]: 1, [stopping]: change === "none" ? 1 : 0 },
				status: change === "none" ? "running" : change === "aborted" ? "aborted" : "unregistered",
				named: change !== "none",
				hint: false,
			});
		} finally {
			for (const unsubscribe of unsubscribes) unsubscribe();
		}
	},
);

/**
 * A park publishes that it began at once and decides only after a yield whether it takes the agent: it takes only an
 * idle agent with no turn in flight, and keeps any other running (AgentLifecycleManager.park). A broadcast leg
 * admitted while its running agent's park waits is delivered: the bus waits the park out, the agent keeps running and
 * takes the leg, and the report names it as reached. A park that takes its agent refuses the leg (the park rows in
 * test/tools/irc.test.ts). Control: with no park, the same admission delivers the leg.
 */
it.each([false, true])("a broadcast leg admitted while its running agent's park waits, parking: %p", async parking => {
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const id = "ParkingRace";
	const handOff = Promise.withResolvers<void>();
	const admit = Promise.withResolvers<void>();
	const seen = new Map<string, number>();
	let park: Promise<void> | undefined;
	let pending: Promise<AgentToolResult<CoordinationDetails>> | undefined;
	const { session } = await holdRunning(id);
	const unsubscribe = countBroadcasts(session, seen, id);
	try {
		const deliver = session.deliverIrcMessage.bind(session);
		let atAdmission: { parking: boolean; attached: boolean } | undefined;
		vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
			if (message.broadcast !== true) return deliver(message);
			handOff.resolve();
			await admit.promise;
			// The park began and has not decided yet.
			atAdmission = { parking: lifecycle.isParking(id), attached: registry.get(id)?.session === session };
			return deliver(message);
		});
		pending = executeSend({ registry, senderId: MAIN }, { to: "all", message: BROADCAST });
		await handOff.promise;
		// The admission's continuation is queued first; the park's detach comes after the park's first yield.
		admit.resolve();
		if (parking) park = lifecycle.park(id);
		const result = await pending;
		await park;
		expect({
			atAdmission,
			received: seen.get(id),
			receipts: result.details?.receipts,
			isError: result.isError,
			named: textOf(result).includes(`${SKIPPED_LINES.parked}: ${id}.`),
			status: registry.get(id)?.status,
		}).toEqual({
			atAdmission: { parking, attached: true },
			received: 1,
			receipts: [{ to: id, outcome: "injected" }],
			isError: false,
			named: false,
			status: "running",
		});
	} finally {
		unsubscribe();
		admit.resolve();
		await pending?.catch(() => {});
		await park;
	}
});

/**
 * The bus checks a broadcast leg's recipient before it calls the session, but that call can wait for the session's
 * admission (a worker's RPC) while the Agent Hub kills the recipient. The session checks its agent again when it admits
 * the leg and refuses it: the killed session receives nothing, and the report names it as stopped. Control: with no
 * kill, the same delayed admission delivers the leg.
 */
it.each([false, true])("a broadcast leg whose admission waits across an Agent Hub kill, kill: %p", async killed => {
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const id = "AdmissionRace";
	const handOff = Promise.withResolvers<void>();
	const admit = Promise.withResolvers<void>();
	const disposing = Promise.withResolvers<void>();
	const dispose = Promise.withResolvers<void>();
	const seen = new Map<string, number>();
	let kill: Promise<boolean> | undefined;
	const { session } = await holdRunning(id);
	const unsubscribe = countBroadcasts(session, seen, id);
	try {
		const deliver = session.deliverIrcMessage.bind(session);
		vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
			if (message.broadcast !== true) return deliver(message);
			handOff.resolve();
			await admit.promise;
			return deliver(message);
		});
		const disposeSession = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args) => {
			disposing.resolve();
			await dispose.promise;
			return disposeSession(...args);
		});
		const sent = executeSend({ registry, senderId: MAIN }, { to: "all", message: BROADCAST });
		await handOff.promise;
		if (killed) {
			kill = lifecycle.release(id, undefined, { tombstone: true });
			await disposing.promise;
			expect(registry.get(id)).toMatchObject({ status: "aborted", session: null });
		}
		admit.resolve();
		const result = await sent;
		expect({
			received: seen.get(id),
			receipts: result.details?.receipts,
			isError: result.isError,
			named: textOf(result).includes(`${SKIPPED_LINES.stopped}: ${id}.`),
		}).toEqual({
			received: killed ? 0 : 1,
			receipts: killed
				? [{ to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "stopped" }]
				: [{ to: id, outcome: "injected" }],
			isError: false,
			named: killed,
		});
	} finally {
		unsubscribe();
		admit.resolve();
		dispose.resolve();
		await kill;
	}
});

/**
 * A broadcast leg whose admission the session rejects (a worker's link closed) after an Agent Hub kill is that stop,
 * not a failure: the report names the killed recipient as stopped, nothing is kept for it, and the send does not fail.
 * Control: the same rejection while the recipient still runs is a failed leg, and the send fails.
 */
it.each([false, true])("a broadcast leg the session rejects, Agent Hub kill during admission: %p", async killed => {
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const id = "RejectedAdmission";
	const linkError = "recipient worker link closed before admission";
	const handOff = Promise.withResolvers<void>();
	const closeLink = Promise.withResolvers<void>();
	let pending: Promise<AgentToolResult<CoordinationDetails>> | undefined;
	const { session } = await holdRunning(id);
	try {
		const deliver = session.deliverIrcMessage.bind(session);
		vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
			if (message.broadcast !== true) return deliver(message);
			handOff.resolve();
			await closeLink.promise;
			throw new Error(linkError);
		});
		pending = executeSend({ registry, senderId: MAIN }, { to: "all", message: BROADCAST });
		await handOff.promise;
		if (killed) {
			expect(await lifecycle.release(id, undefined, { tombstone: true })).toBe(true);
			expect(registry.get(id)).toMatchObject({ status: "aborted", session: null });
		}
		closeLink.resolve();
		const result = await pending;
		expect({
			isError: result.isError,
			named: textOf(result).includes(`${SKIPPED_LINES.stopped}: ${id}.`),
			receipts: result.details?.receipts,
			kept: IrcBus.global().take(id)?.body,
		}).toEqual({
			isError: !killed,
			named: killed,
			receipts: killed
				? [{ to: id, outcome: "failed", error: expect.stringContaining(STOPPED), stopReason: "stopped" }]
				: [{ to: id, outcome: "failed", error: linkError }],
			kept: killed ? undefined : BROADCAST,
		});
	} finally {
		closeLink.resolve();
		await pending?.catch(() => {});
	}
});
