/**
 * A broadcast (`agent://all`) reaches only the agents running when it is sent, and it starts none (INFRA-10195).
 * Real subagents run on a scripted model, and the parent ends each in one of the ways a parent ends one: it lets it
 * finish, the idle timer parks it, the Agent Hub kills it, `proc://<id>/kill` kills its registration after it
 * finished, or `proc://<id>/kill` kills its job while it runs. One more is still running. Then Main broadcasts.
 * None of the ended subagents starts a turn or receives the message, and the broadcast names the idle ones it left
 * out. The running subagent gets the broadcast, and a direct message still resumes the subagent that finished.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentStatus, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import {
	HELD,
	type LiveParent,
	openReviveEnv,
	type RecordedRequest,
	type ReviveEnv,
	taskSpawn,
	userTexts,
} from "./revive-harness";

const BROADCAST = "Everyone: post one status line.";
const DIRECT = "Finished: post one status line.";
/**
 * How long a broadcast may take to start a turn it starts. A turn that never starts sends no event to await, so the
 * rows that expect none wait this long; the direct-message row shows a wake's first request comes well within it.
 */
const WAKE_BOUND_MS = 3_000;

/** The ways a parent ends a subagent, each with the subagent that ends that way. */
const ENDED = ["Finished", "Parked", "HubKilled", "KilledAfterFinish", "KilledRunning"] as const;
type EndedId = (typeof ENDED)[number];

interface Observed {
	/** The subagent's registry status after its parent ended it; `unregistered` when it has no record. */
	statusAfterEnd: AgentStatus | "unregistered";
	/** The broadcast's receipt for it, or `not addressed`. */
	addressed: IrcDeliveryReceipt["outcome"] | "not addressed";
	/** It entered `running` after the broadcast was sent. */
	started: boolean;
	/** The broadcast's report names it among the idle peers it left out. */
	namedAsSkipped: boolean;
}

function statusOf(id: string): AgentStatus | "unregistered" {
	return AgentRegistry.global().get(id)?.status ?? "unregistered";
}

function mentions(request: RecordedRequest, body: string): boolean {
	return userTexts(request).some(text => text.includes(body));
}

/** Polls `done` until it holds or `boundMs` passes: what a broadcast did not start has no signal of its own to await. */
async function until(done: () => boolean, boundMs: number): Promise<boolean> {
	const deadline = Date.now() + boundMs;
	while (!done()) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
	return true;
}

/** Waits for every turn a live subagent runs, so a turn the broadcast started ends inside the test. */
async function idleAll(ids: readonly string[]): Promise<void> {
	for (const id of ids) {
		const session = AgentRegistry.global().get(id)?.session;
		if (session && isLocalAgentSession(session)) await session.agent.waitForIdle();
	}
}

describe("a broadcast after a parent ended its subagents", () => {
	let env: ReviveEnv | undefined;
	let root: LiveParent | undefined;
	let jobs: AsyncJobManager | undefined;
	let running: { abort: AbortController; run: Promise<unknown> } | undefined;
	const statusAfterEnd = new Map<string, AgentStatus | "unregistered">();
	const started = new Set<string>();
	let broadcastText = "";
	let receipts: IrcDeliveryReceipt[] = [];
	let broadcastRequests = 0;

	beforeAll(async () => {
		env = await openReviveEnv();
		root = env.createLiveParent();
		env.installColdReviver(root);
		const registry = AgentRegistry.global();
		registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", status: "running", session: null });
		jobs = new AsyncJobManager({});
		const parent: ToolSession = {
			cwd: env.cwd,
			hasUI: false,
			settings: Settings.isolated({ "launch.enabled": false }),
			getSessionFile: () => null,
			getSessionId: () => "root-session",
			getSessionSpawns: () => "*",
			getAgentId: () => MAIN_AGENT_ID,
			asyncJobManager: jobs,
			agentRegistry: registry,
			agentLifecycle: () => env!.lifecycle,
		};
		const write = new WriteTool(parent);
		const spawnJob = (id: string): void => {
			jobs!.register(
				"task",
				id,
				async ({ signal }) => {
					try {
						await runSubprocess({ ...taskSpawn(env!, root!.toolSession, id), signal });
					} catch {}
					return "ended";
				},
				{ id, ownerId: MAIN_AGENT_ID },
			);
		};

		// It finished: kept alive, idle.
		await env.spawn(taskSpawn(env, root.toolSession, "Finished"));
		// It finished, then the idle timer parked it.
		await env.spawn(taskSpawn(env, root.toolSession, "Parked"));
		await env.park("Parked");
		// It finished, then the Agent Hub killed it.
		await env.spawn(taskSpawn(env, root.toolSession, "HubKilled"));
		await env.kill("HubKilled");
		// Its job finished, then its parent killed it with `proc://<id>/kill`.
		spawnJob("KilledAfterFinish");
		await jobs.waitForAll();
		const killedAfter = await write.execute("kill-after-finish", { path: "proc://KilledAfterFinish/kill" });
		expect(killedAfter.details?.proc).toMatchObject({
			cancelled: [{ id: "KilledAfterFinish", status: "cancelled" }],
		});

		// From here every first request is held: the run it starts stays in flight. A turn the broadcast started is
		// answered at once, since its conversation carries the broadcast.
		env.respond = request => (mentions(request, BROADCAST) || mentions(request, DIRECT) ? undefined : HELD);
		// Its parent killed its job with `proc://<id>/kill` while it ran.
		const killedStarted = env.nextRequest();
		spawnJob("KilledRunning");
		await killedStarted;
		const killedRunning = await write.execute("kill-running", { path: "proc://KilledRunning/kill" });
		expect(killedRunning.details?.proc).toMatchObject({ cancelled: [{ id: "KilledRunning", status: "cancelled" }] });
		await jobs.waitForAll();
		for (const id of ENDED) statusAfterEnd.set(id, statusOf(id));

		// Still running: its first request is held.
		const runningStarted = env.nextRequest();
		const abort = new AbortController();
		running = {
			abort,
			run: runSubprocess({ ...taskSpawn(env, root.toolSession, "Running"), signal: abort.signal }).catch(() => {}),
		};
		await runningStarted;

		const firstRequest = env.requests.length;
		const unsubscribe = registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.status === "running") started.add(event.ref.id);
		});
		try {
			const result = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
			broadcastText = result.content.find(part => part.type === "text")?.text ?? "";
			receipts = result.details?.receipts ?? [];
			await until(
				() => env!.requests.slice(firstRequest).some(request => mentions(request, BROADCAST)),
				WAKE_BOUND_MS,
			);
			await idleAll(ENDED);
		} finally {
			unsubscribe();
		}
		broadcastRequests = env.requests.slice(firstRequest).filter(request => mentions(request, BROADCAST)).length;
	}, 120_000);

	afterAll(async () => {
		running?.abort.abort();
		await running?.run;
		await jobs?.dispose();
		await env?.close();
	}, 30_000);

	it("starts none of the ended subagents and names the idle ones it left out", () => {
		const skippedLine = broadcastText.split("\n").find(line => line.startsWith("Not sent to")) ?? "";
		const observed = Object.fromEntries(
			ENDED.map((id): [EndedId, Observed] => [
				id,
				{
					statusAfterEnd: statusAfterEnd.get(id) ?? "unregistered",
					addressed: receipts.find(receipt => receipt.to === id)?.outcome ?? "not addressed",
					started: started.has(id),
					namedAsSkipped: skippedLine.includes(id),
				},
			]),
		);
		const notReached = (statusAfterEnd: Observed["statusAfterEnd"], namedAsSkipped: boolean): Observed => ({
			statusAfterEnd,
			addressed: "not addressed",
			started: false,
			namedAsSkipped,
		});
		expect(observed).toEqual({
			Finished: notReached("idle", true),
			Parked: notReached("parked", false),
			HubKilled: notReached("aborted", false),
			KilledAfterFinish: notReached("unregistered", false),
			KilledRunning: notReached("idle", true),
		});
		expect(broadcastRequests).toBe(0);
	});

	it("reaches the subagent that is running", () => {
		expect(receipts.find(receipt => receipt.to === "Running")).toEqual({ to: "Running", outcome: "injected" });
		expect(statusOf("Running")).toBe("running");
	});

	it("leaves a direct message to resume the subagent that finished", async () => {
		const registry = AgentRegistry.global();
		const woke = env!.nextRequest();
		const result = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "Finished", message: DIRECT });
		expect(result.details?.receipts).toEqual([{ to: "Finished", outcome: "woken" }]);
		const request = await withTimeout(woke, WAKE_BOUND_MS, "The direct message started no turn");
		expect(mentions(request, DIRECT)).toBe(true);
		await idleAll(["Finished"]);
	}, 30_000);
});

/**
 * The Agent Hub kills a running subagent (an `aborted` row) while the bus delivers a broadcast leg to it. The bus has
 * read the registry and awaits the subagent's live handle when the kill publishes the row; the kill then awaits storage
 * before it detaches and disposes that handle. The leg fails, the bus does not hand it to that handle (the session's
 * own check at admission, below, would refuse it too, so the row counts the hand-offs), and the killed session
 * receives nothing. Controls: a kill before the send leaves the subagent out of the broadcast, and with no kill the
 * same observer sees the hand-off and the delivery.
 */
it.each([
	{ kill: "none", outcomes: ["injected"], handOffs: 1, seen: ["delivered while running"], status: "running" },
	{ kill: "before the send", outcomes: [], handOffs: 0, seen: ["aborted"], status: "aborted" },
	{ kill: "during the delivery", outcomes: ["failed"], handOffs: 0, seen: ["aborted"], status: "aborted" },
])(
	"a broadcast to a running subagent, Agent Hub kill: $kill",
	async ({ kill, outcomes, handOffs, seen, status }) => {
		const env = await openReviveEnv();
		const registry = AgentRegistry.global();
		const id = "HubKillRace";
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			await env.spawn(taskSpawn(env, root.toolSession, id));
			const session = registry.get(id)?.session;
			if (!session || !isLocalAgentSession(session)) throw new Error(`${id} has no adopted local session`);
			// A direct message resumes it, and the turn it starts is held: the subagent runs, adopted by the lifecycle.
			env.respond = () => HELD;
			const resumed = env.nextRequest();
			const direct = await executeSend(
				{ registry, senderId: MAIN_AGENT_ID },
				{ to: id, message: "Hold this turn." },
			);
			expect(direct.details?.receipts).toEqual([{ to: id, outcome: "woken" }]);
			await withTimeout(resumed, 5_000, `${id} never ran its resumed turn`);
			expect(registry.get(id)?.status).toBe("running");

			const deliver = session.deliverIrcMessage.bind(session);
			let handedOff = 0;
			vi.spyOn(session, "deliverIrcMessage").mockImplementation(message => {
				if (message.broadcast === true) ++handedOff;
				return deliver(message);
			});
			const observed: string[] = [];
			const offRegistry = registry.onChange(event => {
				if (event.type === "status_changed" && event.ref.id === id && event.ref.status === "aborted") {
					observed.push("aborted");
				}
			});
			const offSession = session.subscribe(event => {
				if (event.type === "irc_message" && JSON.stringify(event.message.details).includes(BROADCAST)) {
					observed.push(`delivered while ${statusOf(id)}`);
				}
			});
			try {
				if (kill === "before the send") await env.kill(id);
				const sent = executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
				// The send's first step reads the registry and awaits the adopted live handle; the kill starts after it.
				const killing = kill === "during the delivery" ? Promise.resolve().then(() => env.kill(id)) : undefined;
				const [result] = await Promise.all([sent, killing]);
				expect({
					observed,
					outcomes: result.details?.receipts?.map(receipt => receipt.outcome) ?? [],
					handOffs: handedOff,
					status: statusOf(id),
				}).toEqual({ observed: [...seen], outcomes: [...outcomes], handOffs, status });
			} finally {
				offRegistry();
				offSession();
			}
		} finally {
			vi.restoreAllMocks();
			await env.close();
		}
	},
	25_000,
);

/** The stop refusal's words: a broadcast leg whose recipient stopped running after the broadcast chose it. */
const STOPPED = "stopped running before the broadcast reached it";

/** The report's line for each reason a recipient stopped running after the roster read, before its names. */
const SKIPPED_LINES = {
	parked: "parked peer(s), because they parked before the broadcast reached them",
	stopped: "stopped peer(s), because they were stopped before the broadcast reached them",
	removed: "removed peer(s), because their records were removed before the broadcast reached them",
} as const;

/**
 * Spawns `id` and lets its first run finish, then resumes it with a direct message whose turn is held: from here it
 * runs a turn. Later requests are held too.
 */
async function holdRunning(env: ReviveEnv, root: LiveParent, id: string): Promise<AgentSession> {
	const registry = AgentRegistry.global();
	env.respond = undefined;
	await env.spawn(taskSpawn(env, root.toolSession, id));
	const session = localSession(registry.get(id)?.session);
	env.respond = () => HELD;
	const resumed = env.nextRequest();
	const direct = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: id, message: "Hold this turn." });
	expect(direct.details?.receipts).toEqual([{ to: id, outcome: "woken" }]);
	await withTimeout(resumed, 5_000, `${id} never ran its resumed turn`);
	expect(registry.isRunning(registry.get(id)!)).toBe(true);
	return session;
}

/** Counts the `irc_message` events of `session` that carry the broadcast; returns the unsubscribe function. */
function countBroadcasts(session: AgentSession, seen: Map<string, number>, id: string): () => void {
	seen.set(id, 0);
	return session.subscribe(event => {
		if (event.type === "irc_message" && JSON.stringify(event.message.details).includes(BROADCAST)) {
			seen.set(id, (seen.get(id) ?? 0) + 1);
		}
	});
}

/**
 * The bus checks a broadcast leg's recipient before it calls the session, but that call can wait for the session's
 * admission (a worker's RPC) while the Agent Hub kills the recipient. The session checks its agent again when it
 * admits the leg, and refuses it: the killed session receives nothing, and the sender gets the stop refusal. Control:
 * with no kill, the same delayed admission delivers the leg.
 */
it.each([false, true])(
	"a broadcast leg whose admission waits across an Agent Hub kill, kill=%s",
	async killed => {
		const env = await openReviveEnv();
		const registry = AgentRegistry.global();
		const id = "AdmissionRace";
		const handOff = Promise.withResolvers<void>();
		const admit = Promise.withResolvers<void>();
		const disposing = Promise.withResolvers<void>();
		const dispose = Promise.withResolvers<void>();
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			const session = await holdRunning(env, root, id);
			const deliver = session.deliverIrcMessage.bind(session);
			vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
				// The session's admission comes after the bus entered the call.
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
			const observed: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "irc_message" && JSON.stringify(event.message.details).includes(BROADCAST)) {
					observed.push(statusOf(id));
				}
			});
			let kill: Promise<void> | undefined;
			try {
				const sent = executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
				await withTimeout(handOff.promise, 5_000, "The bus never called the session");
				if (killed) {
					kill = env.kill(id);
					await withTimeout(disposing.promise, 5_000, "The Agent Hub kill never reached the session's disposal");
					expect(registry.get(id)).toMatchObject({ status: "aborted", session: null });
				}
				admit.resolve();
				const result = await withTimeout(sent, 5_000, "The broadcast never settled");
				expect({ receivedWhile: observed, receipts: result.details?.receipts }).toEqual({
					receivedWhile: killed ? [] : ["running"],
					receipts: killed
						? [{ to: id, outcome: "failed", error: expect.stringContaining(STOPPED) }]
						: [{ to: id, outcome: "injected" }],
				});
			} finally {
				unsubscribe();
				admit.resolve();
				dispose.resolve();
				await kill;
			}
		} finally {
			vi.restoreAllMocks();
			await env.close();
		}
	},
	25_000,
);

/**
 * A broadcast selects by the live session's running state, not by the registry status, which changes only when the
 * session's idle notice arrives. A subagent whose run finished while that notice is delayed is left out and named
 * as skipped. Controls: with the notice on time it is left out the same way, and a subagent that runs a turn receives
 * the broadcast (`reaches the subagent that is running`, and `Agent Hub kill: none`).
 */
it.each([false, true])(
	"a broadcast after a subagent's run finished, idle notice delayed=%s",
	async delayed => {
		const env = await openReviveEnv();
		const registry = AgentRegistry.global();
		const id = "FinishedBeforeIdleNotice";
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			const setStatus = registry.setStatus.bind(registry);
			let held = 0;
			vi.spyOn(registry, "setStatus").mockImplementation((agent, status, ...rest) => {
				if (delayed && agent === id && status === "idle") {
					++held;
					return true;
				}
				return setStatus(agent, status, ...rest);
			});
			await env.spawn(taskSpawn(env, root.toolSession, id));
			const ref = registry.get(id);
			if (!ref) throw new Error(`${id} left no registry record`);
			await localSession(ref.session).waitForIdle();
			expect({ status: ref.status, running: registry.isRunning(ref), held: held > 0 }).toEqual({
				status: delayed ? "running" : "idle",
				running: false,
				held: delayed,
			});
			const result = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
			const text = result.content.find(part => part.type === "text")?.text ?? "";
			expect({
				receipts: result.details?.receipts,
				skipped: text.includes(`idle peer(s), because a broadcast starts no agent: ${id}.`),
				hint: text.includes("To resume one, message it directly."),
			}).toEqual({ receipts: [], skipped: true, hint: true });
		} finally {
			vi.restoreAllMocks();
			await env.close();
		}
	},
	25_000,
);

/**
 * A queued broadcast reads the roster once: its address, its queued report and the bus's reservation of its legs all
 * come from that read. The probe changes the recipient on a second roster read by the sender, which only a second
 * read sees: it becomes idle (out of the running set) or parks (out of the visible set, as at E9 `f49d769f`, which
 * sent to every visible peer). With a second read, the job failed with "Message reservation has closed." and nobody
 * received the broadcast. Control: a roster that does not change.
 */
it.each(["none", "idle", "parked"] as const)(
	"a queued broadcast takes its legs from one roster read, recipient on a second read: %s",
	async change => {
		const env = await openReviveEnv();
		const jobs = new AsyncJobManager({});
		const registry = AgentRegistry.global();
		const notices: string[] = [];
		jobs.registerDeliverySink(MAIN_AGENT_ID, (_jobId, text) => {
			notices.push(text);
		});
		const id = "OneRosterRead";
		const seen = new Map<string, number>();
		let unsubscribe = (): void => {};
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			unsubscribe = countBroadcasts(await holdRunning(env, root, id), seen, id);
			const listVisibleTo = registry.listVisibleTo.bind(registry);
			let reads = 0;
			vi.spyOn(registry, "listVisibleTo").mockImplementation(from => {
				if (from === MAIN_AGENT_ID && ++reads === 2 && change !== "none") registry.setStatus(id, change);
				return listVisibleTo(from);
			});
			const write = new WriteTool({ ...root.toolSession, asyncJobManager: jobs, agentRegistry: registry });
			const queued = await write.execute("broadcast", { path: "agent://all", content: BROADCAST });
			const jobId = queued.details?.message?.jobId;
			if (!jobId) throw new Error("The broadcast queued no job");
			await withTimeout(jobs.waitForAll(), 5_000, "The queued broadcast never finished");
			await jobs.drainDeliveries();
			const queuedText = queued.content.find(part => part.type === "text")?.text ?? "";
			// The probe saw the sender's roster read at all; otherwise it could not tell one read from two.
			expect(reads).toBeGreaterThan(0);
			expect({
				skippedInQueuedReport: queuedText.includes("idle peer(s)"),
				job: jobs.getJob(jobId)?.status,
				notices,
				received: seen.get(id),
			}).toEqual({ skippedInQueuedReport: false, job: "completed", notices: [], received: 1 });
		} finally {
			unsubscribe();
			vi.restoreAllMocks();
			await jobs.dispose();
			await env.close();
		}
	},
	25_000,
);

/**
 * A recipient that stops running after the roster read keeps its leg, and the bus refuses that leg with the stop
 * refusal: the Agent Hub kills it (`aborted`), or kills it and its record is then removed (`unregistered`; the bus
 * checks the stop before the lookup that answers "Unknown agent"). The other recipient still receives, and the send
 * does not fail. The report names the stopped recipient on the line for its reason, with no hint to message it: the
 * direct result, and for a queued send the job's result, which it then delivers to the sender. Control: with no
 * change both receive, and the queued send stays silent.
 */
it.each(
	(["queued", "direct"] as const).flatMap(mode =>
		(["none", "aborted", "unregistered"] as const).map(change => ({ mode, change })),
	),
)(
	"a broadcast whose recipient stops after the roster read, $mode, change: $change",
	async ({ mode, change }) => {
		const env = await openReviveEnv();
		const jobs = new AsyncJobManager({});
		const registry = AgentRegistry.global();
		const notices: string[] = [];
		jobs.registerDeliverySink(MAIN_AGENT_ID, (_jobId, text) => {
			notices.push(text);
		});
		const staying = "StayingPeer";
		const stopping = "StoppingPeer";
		const seen = new Map<string, number>();
		const unsubscribes: Array<() => void> = [];
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			for (const id of [staying, stopping]) {
				unsubscribes.push(countBroadcasts(await holdRunning(env, root, id), seen, id));
			}
			const bus = IrcBus.global();
			const send = bus.send.bind(bus);
			let selected = 0;
			vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
				// The roster read chose the recipient; it stops before the bus delivers its leg.
				if (message.to === stopping && message.broadcast === true) {
					++selected;
					if (change !== "none") await env.kill(stopping);
					if (change === "unregistered") expect(registry.unregister(stopping)).toBe(true);
				}
				return send(message, signal);
			});
			let report: string;
			let outcome: { job?: string; notices?: number; isError?: boolean; receipts?: IrcDeliveryReceipt[] };
			if (mode === "queued") {
				const write = new WriteTool({ ...root.toolSession, asyncJobManager: jobs, agentRegistry: registry });
				const queued = await write.execute("broadcast", { path: "agent://all", content: BROADCAST });
				const jobId = queued.details?.message?.jobId;
				if (!jobId) throw new Error("The broadcast queued no job");
				await withTimeout(jobs.waitForAll(), 10_000, "The queued broadcast never finished");
				await jobs.drainDeliveries();
				report = notices.join("\n");
				outcome = { job: jobs.getJob(jobId)?.status, notices: notices.length };
			} else {
				const result = await executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
				report = result.content.find(part => part.type === "text")?.text ?? "";
				outcome = { isError: result.isError, receipts: result.details?.receipts };
			}
			const line = change === "aborted" ? SKIPPED_LINES.stopped : SKIPPED_LINES.removed;
			expect({
				selected,
				outcome,
				received: Object.fromEntries(seen),
				status: statusOf(stopping),
				named: change !== "none" && report.includes(`${line}: ${stopping}.`),
				hint: report.includes("message it directly"),
			}).toEqual({
				selected: 1,
				outcome:
					mode === "queued"
						? { job: "completed", notices: change === "none" ? 0 : 1 }
						: {
								isError: false,
								receipts: [
									{ to: staying, outcome: "injected" },
									change === "none"
										? { to: stopping, outcome: "injected" }
										: { to: stopping, outcome: "failed", error: expect.stringContaining(STOPPED) },
								],
							},
				received: { [staying]: 1, [stopping]: change === "none" ? 1 : 0 },
				status: change === "none" ? "running" : change === "aborted" ? "aborted" : "unregistered",
				named: change !== "none",
				hint: false,
			});
		} finally {
			for (const unsubscribe of unsubscribes) unsubscribe();
			vi.restoreAllMocks();
			await jobs.dispose();
			await env.close();
		}
	},
	30_000,
);

/**
 * A park publishes that it began at once and detaches the session only after a yield. A broadcast leg whose admission
 * comes in between is refused: the session checks for a park that began when it admits the leg, the parking agent
 * receives nothing, and the report names it as parked. Control: with no park, the same admission delivers the leg.
 */
it.each([false, true])(
	"a broadcast leg admitted after a park began, parking=%s",
	async parking => {
		const env = await openReviveEnv();
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const id = "ParkingRace";
		const handOff = Promise.withResolvers<void>();
		const admit = Promise.withResolvers<void>();
		const observed: string[] = [];
		let park: Promise<void> | undefined;
		let sent: Promise<unknown> | undefined;
		let unsubscribe = (): void => {};
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			const session = await holdRunning(env, root, id);
			const deliver = session.deliverIrcMessage.bind(session);
			let atAdmission: { parking: boolean; attached: boolean } | undefined;
			vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
				if (message.broadcast !== true) return deliver(message);
				handOff.resolve();
				await admit.promise;
				// The park began and has not detached the session yet.
				atAdmission = { parking: lifecycle.isParking(id), attached: registry.get(id)?.session === session };
				return deliver(message);
			});
			unsubscribe = session.subscribe(event => {
				if (event.type === "irc_message" && JSON.stringify(event.message.details).includes(BROADCAST)) {
					observed.push(lifecycle.isParking(id) ? "parking" : "running");
				}
			});
			const pending = executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
			sent = pending;
			await withTimeout(handOff.promise, 5_000, "The bus never called the session");
			// The admission's continuation is queued first; the park's detach comes after the park's first yield.
			admit.resolve();
			if (parking) park = lifecycle.park(id);
			const result = await withTimeout(pending, 5_000, "The broadcast never settled");
			await park;
			const text = result.content.find(part => part.type === "text")?.text ?? "";
			expect({
				atAdmission,
				receivedWhile: observed,
				receipts: result.details?.receipts,
				named: text.includes(`${SKIPPED_LINES.parked}: ${id}.`),
				status: statusOf(id),
			}).toEqual({
				atAdmission: { parking, attached: true },
				receivedWhile: parking ? [] : ["running"],
				receipts: parking
					? [{ to: id, outcome: "failed", error: expect.stringContaining(STOPPED) }]
					: [{ to: id, outcome: "injected" }],
				named: parking,
				status: parking ? "parked" : "running",
			});
		} finally {
			unsubscribe();
			admit.resolve();
			await sent?.catch(() => {});
			await park;
			vi.restoreAllMocks();
			await env.close();
		}
	},
	25_000,
);

/**
 * A broadcast leg whose admission the session rejects (a worker's link closed) after an Agent Hub kill is that stop,
 * not a failure: the report names the killed recipient as stopped, nothing is kept for it, and the send does not
 * fail. Control: the same rejection while the recipient still runs is a failed leg the bus keeps for a later read,
 * and the send fails.
 */
it.each([false, true])(
	"a broadcast leg the session rejects, Agent Hub kill during admission=%s",
	async killed => {
		const env = await openReviveEnv();
		const registry = AgentRegistry.global();
		const id = "RejectedAdmission";
		const linkError = "recipient worker link closed before admission";
		const handOff = Promise.withResolvers<void>();
		const closeLink = Promise.withResolvers<void>();
		let sent: Promise<unknown> | undefined;
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null });
			const session = await holdRunning(env, root, id);
			const deliver = session.deliverIrcMessage.bind(session);
			vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
				if (message.broadcast !== true) return deliver(message);
				handOff.resolve();
				await closeLink.promise;
				throw new Error(linkError);
			});
			const pending = executeSend({ registry, senderId: MAIN_AGENT_ID }, { to: "all", message: BROADCAST });
			sent = pending;
			await withTimeout(handOff.promise, 5_000, "The bus never called the session");
			if (killed) {
				await env.kill(id);
				expect(registry.get(id)).toMatchObject({ status: "aborted", session: null });
			}
			closeLink.resolve();
			const result = await withTimeout(pending, 5_000, "The broadcast never settled");
			const text = result.content.find(part => part.type === "text")?.text ?? "";
			expect({
				isError: result.isError,
				named: text.includes(`${SKIPPED_LINES.stopped}: ${id}.`),
				receipts: result.details?.receipts,
			}).toEqual({
				isError: !killed,
				named: killed,
				receipts: [
					killed
						? { to: id, outcome: "failed", error: expect.stringContaining(STOPPED) }
						: { to: id, outcome: "failed", error: linkError, kept: true },
				],
			});
		} finally {
			closeLink.resolve();
			await sent?.catch(() => {});
			vi.restoreAllMocks();
			await env.close();
		}
	},
	25_000,
);
