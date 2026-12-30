/**
 * A kill (`executeCancel`) is bound to the owner conversation that asks it, not to the job's name: a settled job
 * that moved to another conversation of the owner's name gives a kill from the conversation it moved away from no
 * result (the result's claim refuses another session instance), and that result reaches the conversation it moved
 * to once. Here the first conversation kills the child's job after the job moved to the second conversation, while
 * the second conversation's delivery is parked behind its running tool call.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { executeCancel } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/launch/client";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { PipeStreams, Shell } from "@oh-my-pi/pi-natives";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "wake-owner-kill-moved" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-SECOND-CONVERSATION-4471";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function holdStep(name: string) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name,
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	return { ready, go, step };
}

const called = (name: string) => ({ content: [{ type: "toolCall" as const, name, arguments: {} }] });

/** A parent conversation under the owner's name; with `busy`, its first prompt runs a held tool call. */
async function parentSession(manager: AsyncJobManager, title: string, busy?: AgentTool): Promise<AgentSession> {
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		...(busy ? { tools: [busy] } : {}),
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: (): MockResponse => {
			calls++;
			if (busy && calls === 1) return called(busy.name);
			return { content: ["parent acknowledges"] };
		},
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	await live.sessionManager.setSessionName(title, "user");
	return live;
}

function heldChild(manager: AsyncJobManager) {
	const held = holdStep("hold_step");
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [held.step],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return called(held.step.name);
			return { content: [marker] };
		},
	});
	AgentRegistry.global().register({
		id: child,
		displayName: child,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(live, {
		id: child,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		structured: false,
		storeMaskCwd: rows.dir,
	});
	return { live, ...held };
}

function askFrom(asker: AgentSession, body: string) {
	return IrcBus.global().send({
		from: parent,
		to: child,
		body,
		fromInstance: asker.instanceId,
		fromSession: sessionNameOf(asker),
	});
}

function ownerToolSession(live: AgentSession, manager: AsyncJobManager): ToolSession {
	return {
		cwd: rows.dir,
		hasUI: false,
		taskDepth: 0,
		settings: Settings.isolated({ "launch.enabled": false }),
		getAgentId: () => parent,
		getAgentSession: () => live,
		getSessionFile: () => null,
		asyncJobManager: manager,
		agentRegistry: AgentRegistry.global(),
	} as unknown as ToolSession;
}

function markerCount(live: AgentSession): number {
	return live.agent.state.messages.filter(message => JSON.stringify(message).includes(marker)).length;
}

it("a kill by a conversation the settled job moved away from neither hands its result over nor takes it from the conversation it moved to", async () => {
	const manager = new AsyncJobManager({});
	const first = await parentSession(manager, "first owner");
	const { live, ready, go } = heldChild(manager);
	const busy = holdStep("second_busy");
	try {
		expect((await askFrom(first, "initial work")).outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the wake did not start");
		expect(manager.getJob(child)?.ownerInstanceId).toBe(first.instanceId);
		const second = await parentSession(manager, "second owner", busy.step);
		expect((await askFrom(second, "send me your report")).outcome).toBe("injected");
		const secondTurn = second.prompt("long work of the second conversation");
		await withTimeout(busy.ready.promise, 3_000, "the second conversation's tool did not start");
		go.resolve();
		await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await manager.waitForAll();
		const job = manager.getJob(child);
		const before = {
			boundToSecond: job?.ownerInstanceId === second.instanceId,
			status: job?.status,
			consumed: manager.isJobResultConsumed(child),
		};
		const killed = await executeCancel(ownerToolSession(first, manager), manager, parent, [child]);
		const killText = killed.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		busy.go.resolve();
		await secondTurn;
		await withTimeout(second.waitForIdle(), 5_000, "the second conversation did not finish");
		await manager.drainDeliveries({ filter: { ownerId: parent } });
		await withTimeout(second.waitForIdle(), 5_000, "the second conversation did not finish");
		const state = {
			before,
			killHandsItOver: killText.includes(marker),
			atSecond: markerCount(second),
			atFirst: markerCount(first),
		};
		console.log(`kill-moved: ${JSON.stringify(state)}\n--- kill text ---\n${killText}`);
		expect(state).toEqual({
			before: { boundToSecond: true, status: "completed", consumed: false },
			killHandsItOver: false,
			atSecond: 1,
			atFirst: 0,
		});
	} finally {
		go.resolve();
		busy.go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

/**
 * After a real `/new`, a `proc://` kill acts on the caller's conversation only: a running job still bound to the
 * instance the `/new` left keeps running, its abort signal unfired, and the kill says whose job it is (that
 * instance); one bound to the current instance is cancelled.
 */
it.each(["old", "current"] as const)(
	"a proc kill after /new stops a running job only when it is bound to the caller's instance (%s)",
	async binding => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager, "owner before new");
		const previous = main.instanceId;
		const guard = Promise.withResolvers<string>();
		let signal: AbortSignal | undefined;
		try {
			expect(await main.newSession()).toBe(true);
			expect(main.instanceId).not.toBe(previous);
			const ownerInstanceId = binding === "old" ? previous : main.instanceId;
			const id = manager.register(
				"task",
				"worker registered with a captured owner",
				context => {
					signal = context.signal;
					return guard.promise;
				},
				{ id: "instance-bound-running", ownerId: parent, ownerInstanceId },
			);
			expect(manager.getJob(id)?.status).toBe("running");
			const killed = await new ProcProtocolHandler().write(parseInternalUrl(`proc://${id}/kill`), "", {
				session: ownerToolSession(main, manager),
			});
			const text = killed.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			const observed = {
				status: manager.getJob(id)?.status,
				aborted: signal?.aborted === true,
				outcome: text.includes("Did not cancel")
					? "refused"
					: text.includes("Cancelled background job")
						? "cancelled"
						: text,
				namesTheOldInstance: text.includes(previous),
			};
			console.log(`proc kill (${binding}): ${JSON.stringify({ ...observed, text })}`);
			expect(observed).toEqual(
				binding === "old"
					? { status: "running", aborted: false, outcome: "refused", namesTheOldInstance: true }
					: { status: "cancelled", aborted: true, outcome: "cancelled", namesTheOldInstance: false },
			);
		} finally {
			guard.resolve("done");
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

/**
 * A marked report the IRC bus admits into a pending owner wait that ends before the hand-off completes is kept in
 * the owner's mailbox (`IrcDeliveryReceipt.kept`). That copy is the report's one route, and the claim follows it: a
 * read that takes it settles the claim as reported, so the owner gets the result once, from its next read, and no
 * later `wait` hands it over again. When the bus drops the copy unread (the owner parks before its next read, and the
 * bus forgets it; or the owner's mailbox overflows), the claim goes back to the row, and the owner's next `wait`
 * takes the result from the row, once. A wait that takes the report keeps it once too.
 */
it.each([
	"waiter aborts",
	"waiter accepts",
	"waiter aborts, then the owner parks before its next read",
	"waiter aborts, then the owner's mailbox overflows before its next read",
] as const)(
	"delivers one report when an IRC admission race ends and the %s",
	async mode => {
		const manager = new AsyncJobManager({});
		const main = await parentSession(manager, "owner during admission");
		const publisher = new AsyncJobManager({});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<boolean>();
		const controller = new AbortController();
		const waiting = IrcBus.global()
			.wait(
				parent,
				{
					from: child,
					instanceId: main.instanceId,
					admit: async () => {
						entered.resolve();
						await release.promise;
						return "injected";
					},
				},
				0,
				controller.signal,
			)
			.catch(() => null);
		const settle = publisher.settleResultClaim.bind(publisher);
		vi.spyOn(publisher, "settleResultClaim").mockImplementation((ref, delivered) => {
			settle(ref, delivered);
			settled.resolve(delivered);
		});
		try {
			const id = publisher.publishCompleted(
				"task",
				"bound result",
				{ text: marker },
				{
					id: "buffered-owner-report",
					ownerId: parent,
					agentId: child,
					ownerInstanceId: main.instanceId,
					ownerConversation: { instanceId: main.instanceId },
				},
			);
			await withTimeout(entered.promise, 5_000, "the real bus did not admit the report into its pending wait");
			expect(publisher.resultClaimHolder(id)).toBe("reporting");
			if (mode !== "waiter accepts") controller.abort();
			release.resolve();
			const directly = await withTimeout(waiting, 5_000, "the first bus wait did not settle");
			const kept = IrcBus.global().unreadCount(parent);
			if (mode === "waiter aborts, then the owner parks before its next read") {
				// The idle TTL parks the owner: the bus forgets it and its mailbox. A later message revives it.
				AgentRegistry.global().setStatus(parent, "parked");
				AgentRegistry.global().setStatus(parent, "idle");
			}
			if (mode === "waiter aborts, then the owner's mailbox overflows before its next read") {
				// Hand-offs to the owner's session fail, so the bus keeps each message until the mailbox is full and
				// drops its oldest, the report.
				const busy = vi.spyOn(main, "deliverIrcMessage").mockRejectedValue(new Error("owner session busy"));
				for (let filler = 0; filler < 100; filler++) {
					const receipt = await IrcBus.global().send({ from: "Filler", to: parent, body: `filler ${filler}` });
					expect(receipt.kept).toBe(true);
				}
				busy.mockRestore();
			}
			if (mode !== "waiter aborts" && mode !== "waiter accepts") {
				await withTimeout(settled.promise, 5_000, "the report dropped unread did not hand its claim back");
			}
			const tool = new WaitTool(ownerToolSession(main, publisher));
			const first = await tool.execute("first", {});
			const second = await tool.execute("second", {});
			const delivered = await withTimeout(settled.promise, 5_000, "the report did not settle its real claim");
			const saw = {
				kept,
				directly: directly?.body.includes(marker) ?? false,
				first: JSON.stringify(first.content).includes(marker),
				second: JSON.stringify(second.content).includes(marker),
				delivered,
				holder: publisher.resultClaimHolder(id),
			};
			console.log(`admission race (${mode}): ${JSON.stringify(saw)}`);
			// Once the mailbox overflowed, the first wait returns the mail that filled it, and the job's result waits
			// for the next one.
			expect(saw).toEqual(
				mode === "waiter accepts"
					? { kept: 0, directly: true, first: false, second: false, delivered: true, holder: "reported" }
					: mode === "waiter aborts"
						? { kept: 1, directly: false, first: true, second: false, delivered: true, holder: "reported" }
						: mode === "waiter aborts, then the owner parks before its next read"
							? { kept: 1, directly: false, first: true, second: false, delivered: false, holder: "recovered" }
							: { kept: 1, directly: false, first: false, second: true, delivered: false, holder: "recovered" },
			);
		} finally {
			controller.abort();
			release.resolve();
			await publisher.dispose({ timeoutMs: 1_000 });
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

/**
 * A committed `/new` retires what the conversation it left still holds: a completed job a live `wait` watches, bound
 * to no entry, is not kept for that wait, so the replacement's `proc://` neither shows its result nor finds its row.
 */
it("a committed /new cannot expose a watched, unbound result from the previous conversation through proc", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000 });
	const main = await parentSession(manager, "owner before new");
	const original = main.instanceId;
	const release = Promise.withResolvers<string>();
	const id = manager.register("task", "prior conversation work", () => release.promise, { ownerId: parent });
	manager.watchJobs([id]);
	try {
		release.resolve(marker);
		await manager.getJob(id)?.promise;
		expect(manager.getJob(id)?.status).toBe("completed");
		expect(await main.newSession()).toBe(true);
		expect(main.instanceId).not.toBe(original);
		const inspected = await new ProcProtocolHandler()
			.resolve(parseInternalUrl(`proc://${id}`), { session: ownerToolSession(main, manager) })
			.then(
				resource => resource.content,
				error => String(error),
			);
		console.log(`replacement proc: ${JSON.stringify({ row: manager.getJob(id)?.status, inspected })}`);
		expect(inspected).not.toContain(marker);
		expect(manager.getJob(id)).toBeUndefined();
	} finally {
		manager.unwatchJobs([id]);
		await manager.dispose({ timeoutMs: 1_000 });
	}
});

/**
 * A `proc://<id>/kill` selects what it acts on as it starts, before its daemon-broker lookup awaits: the caller's
 * conversation and the registration under the id. A kill paused in that lookup stops the job it selected (steady);
 * when a committed `/new` retires that job and a job of the replacement conversation takes its id, or a later job of
 * the same conversation takes the id once the selected one settled, the kill leaves the new job running and says so.
 */
it.each(["steady", "replacement", "same conversation"] as const)(
	"a broker-paused proc kill only stops the registration it selected (%s)",
	async mode => {
		const manager = new AsyncJobManager({ retentionMs: 0 });
		const main = await parentSession(manager, "owner before broker lookup");
		const previous = main.instanceId;
		const session = { ...ownerToolSession(main, manager), settings: Settings.isolated({ "launch.enabled": true }) };
		const entered = Promise.withResolvers<void>();
		const brokerGate = Promise.withResolvers<{ op: "list"; daemons: [] }>();
		vi.spyOn(daemonClient, "daemonClientForProject").mockResolvedValue({
			request: () => {
				entered.resolve();
				return brokerGate.promise;
			},
			onCompletion: () => () => {},
		} as unknown as daemonClient.DaemonBrokerClient);
		const old = Promise.withResolvers<string>();
		const later = Promise.withResolvers<string>();
		let oldSignal: AbortSignal | undefined;
		let laterSignal: AbortSignal | undefined;
		const id = manager.register(
			"task",
			"selected background work",
			ctx => {
				oldSignal = ctx.signal;
				return old.promise;
			},
			{ id: "reused-after-lookup", ownerId: parent, ownerInstanceId: previous },
		);
		const row = manager.getJob(id)!;
		const killing = new ProcProtocolHandler().write(parseInternalUrl(`proc://${id}/kill`), "", { session });
		try {
			await withTimeout(entered.promise, 3_000, "the kill did not reach the broker lookup");
			if (mode !== "steady") {
				if (mode === "replacement") {
					expect(await main.newSession()).toBe(true);
					expect(main.instanceId).not.toBe(previous);
				}
				old.resolve("selected work ended");
				await row.promise;
				if (mode === "same conversation") manager.evictCompletedJobs({ ownerId: parent });
				expect(manager.getJob(id)).toBeUndefined();
				const laterId = manager.register(
					"task",
					"later background work",
					ctx => {
						laterSignal = ctx.signal;
						return later.promise;
					},
					{ id, ownerId: parent, ownerInstanceId: main.instanceId },
				);
				expect(laterId).toBe(id);
				expect(manager.getJob(id)?.registration).not.toBe(row.registration);
			}
			brokerGate.resolve({ op: "list", daemons: [] });
			const kill = await withTimeout(killing, 5_000, "the kill did not finish");
			const text = JSON.stringify(kill.content);
			const observed = {
				selectedStopped: mode === "steady" ? oldSignal?.aborted : undefined,
				laterStopped: laterSignal?.aborted,
				status: manager.getJob(id)?.status,
				saysReplaced: text.includes("another job took that id"),
			};
			console.log(`kill across broker lookup (${mode}): ${JSON.stringify({ ...observed, text })}`);
			expect(observed).toEqual(
				mode === "steady"
					? { selectedStopped: true, laterStopped: undefined, status: "cancelled", saysReplaced: false }
					: { selectedStopped: undefined, laterStopped: false, status: "running", saysReplaced: true },
			);
		} finally {
			old.resolve("cleanup");
			later.resolve("cleanup");
			brokerGate.resolve({ op: "list", daemons: [] });
			await killing.catch(() => undefined);
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	15_000,
);

/**
 * `proc://<id>/streams/<n>` of a job whose registration a committed `/new` retired: the conversation that started the
 * job read its pipe bytes before the `/new`; the replacement conversation finds no such job while the retired one
 * still unwinds, so it never reads them.
 */
it("the replacement cannot read a retired, still unwinding job's pipe bytes", async () => {
	const pipeMarker = "PIPE-BYTES-ONLY-FOR-THE-OUTGOING-CONVERSATION-9911";
	const manager = new AsyncJobManager({ retentionMs: 0 });
	const main = await parentSession(manager, "stream owner before new");
	const oldInstance = main.instanceId;
	const streams = new PipeStreams();
	const native = await new Shell().run({
		command: `printf '${pipeMarker}\\n' | cat >/dev/null`,
		cwd: rows.dir,
		streams,
	});
	expect(native.exitCode).toBe(0);
	const release = Promise.withResolvers<string>();
	const id = manager.register("bash", "unwinding pipe job", () => release.promise, {
		ownerId: parent,
		process: { command: "pipeline", cwd: rows.dir, pids: () => [], streams },
	});
	const row = manager.getJob(id)!;
	const controller = new AbortController();
	const session = ownerToolSession(main, manager);
	const waiting = new WaitTool(session).execute("watching-pipe", {}, controller.signal);
	const proc = new ProcProtocolHandler();
	const target = parseInternalUrl(`proc://${id}/streams/1`);
	try {
		for (let attempt = 0; attempt < 100 && !manager.isDeliverySuppressed(id); attempt++) await Promise.resolve();
		expect(manager.isDeliverySuppressed(id)).toBe(true);
		expect(row.status).toBe("running");
		const before = await proc.resolve(target, { session });
		expect(before.content).toContain(pipeMarker);
		expect(await main.newSession()).toBe(true);
		expect(main.instanceId).not.toBe(oldInstance);
		expect(row.status).toBe("cancelled");
		expect(manager.isRegistrationRetired(row.registration)).toBe(true);
		const replacement = await proc.resolve(target, { session }).then(
			resource => resource.content,
			error => String(error),
		);
		console.log(`retired running pipe: ${JSON.stringify({ replacement })}`);
		expect(replacement).not.toContain(pipeMarker);
		expect(replacement).toContain(`Background job not found: ${id}`);
	} finally {
		release.resolve("cleanup");
		controller.abort();
		await waiting.catch(() => undefined);
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

/** A daemon broker whose lookup a `proc://<id>/kill` awaits until the row releases it. */
function pausedBroker() {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<{ op: "list"; daemons: [] }>();
	vi.spyOn(daemonClient, "daemonClientForProject").mockResolvedValue({
		request: () => {
			entered.resolve();
			return gate.promise;
		},
		onCompletion: () => () => {},
	} as unknown as daemonClient.DaemonBrokerClient);
	return { entered, release: () => gate.resolve({ op: "list", daemons: [] }) };
}

/** A running sub agent of the owner outside any job, whose aborts are counted (each held while `hold` is pending). */
function runningSub(manager: AsyncJobManager, id: string, hold?: Promise<void>) {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: id, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => ({ content: ["sub answers"] }),
	});
	let aborts = 0;
	const entered = Promise.withResolvers<void>();
	vi.spyOn(live, "abort").mockImplementation(async () => {
		aborts++;
		entered.resolve();
		if (hold) await hold;
		return [];
	});
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "running",
	});
	return { live, entered, aborts: () => aborts };
}

const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
	result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("\n");

/**
 * A kill acts on what it selected, also when it builds its result: a kill paused in the broker lookup while its
 * selected job settles and is evicted, and a later job of the same conversation takes the id and settles, says
 * another job took the id and neither shows nor claims that job's result, which the owner's conversation still takes.
 */
it("a broker-paused kill whose job was replaced takes no result from the replacement", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000 });
	const main = await parentSession(manager, "settled replacement owner");
	const session = { ...ownerToolSession(main, manager), settings: Settings.isolated({ "launch.enabled": true }) };
	const broker = pausedBroker();
	const old = Promise.withResolvers<string>();
	const replacement = Promise.withResolvers<string>();
	const id = "replaced-before-result";
	manager.register("bash", "the selected job", () => old.promise, { id, ownerId: parent });
	const selected = manager.getJob(id)!;
	const killing = new ProcProtocolHandler().write(parseInternalUrl(`proc://${id}/kill`), "", { session });
	try {
		await withTimeout(broker.entered.promise, 3_000, "the kill did not reach the broker lookup");
		old.resolve("SELECTED-ROW-PAYLOAD");
		await selected.promise;
		manager.evictCompletedJobs({ ownerId: parent });
		expect(manager.getJob(id)).toBeUndefined();
		expect(manager.register("bash", "the replacement", () => replacement.promise, { id, ownerId: parent })).toBe(id);
		const later = manager.getJob(id)!;
		manager.watchJobs([id]);
		replacement.resolve("REPLACEMENT-ROW-PAYLOAD");
		await later.promise;
		expect(manager.resultClaimHolder(id, later.registration)).toBeUndefined();
		broker.release();
		const killed = textOf(await withTimeout(killing, 3_000, "the kill did not finish"));
		const holderAfterKill = manager.resultClaimHolder(id, later.registration);
		// The owner's conversation can still take the replacement's result: the kill took nothing of it.
		const taken = manager.claimResult(
			{ id, registration: later.registration },
			{ route: "snapshot", instanceId: main.instanceId, holdsEntry: undefined },
		);
		const observed = {
			saysReplaced: killed.includes("another job took that id"),
			killShows: killed.includes("REPLACEMENT-ROW-PAYLOAD"),
			holderAfterKill,
			ownerTakes: taken.won ? taken.payload.text : taken.reason,
		};
		console.log(`replaced kill result: ${JSON.stringify({ ...observed, killed })}`);
		expect(observed).toEqual({
			saysReplaced: true,
			killShows: false,
			holderAfterKill: undefined,
			ownerTakes: "REPLACEMENT-ROW-PAYLOAD",
		});
	} finally {
		old.resolve("cleanup");
		replacement.resolve("cleanup");
		broker.release();
		await killing.catch(() => undefined);
		manager.unwatchJobs([id]);
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

/**
 * A kill whose selected job is gone touches nothing registered under its id since: a kill paused in the broker lookup
 * while its job settles and is evicted, and an agent registers under the id, leaves that agent registered and says the
 * job had already finished.
 */
it("a broker-paused kill of a job that ended leaves an agent registered under its id since alone", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000 });
	const main = await parentSession(manager, "selected job founder");
	const session = { ...ownerToolSession(main, manager), settings: Settings.isolated({ "launch.enabled": true }) };
	const broker = pausedBroker();
	const old = Promise.withResolvers<string>();
	const id = "ended-then-agent";
	const registry = AgentRegistry.global();
	expect(manager.register("bash", "the selected job", () => old.promise, { id, ownerId: parent })).toBe(id);
	const selected = manager.getJob(id)!;
	expect(registry.get(id)).toBeUndefined();
	const killing = new ProcProtocolHandler().write(parseInternalUrl(`proc://${id}/kill`), "", { session });
	try {
		await withTimeout(broker.entered.promise, 3_000, "the kill did not reach the broker lookup");
		old.resolve("selected job ended");
		await selected.promise;
		manager.evictCompletedJobs({ ownerId: parent });
		expect(manager.getJob(id)).toBeUndefined();
		registry.register({
			id,
			kind: "sub",
			parentId: parent,
			displayName: "The later agent",
			status: "parked",
			session: null,
		});
		broker.release();
		const killed = textOf(await withTimeout(killing, 3_000, "the kill did not finish"));
		const observed = {
			stillRegistered: registry.get(id)?.displayName,
			saysFinished: killed.includes("already finished"),
		};
		console.log(`ended job kill: ${JSON.stringify({ ...observed, killed })}`);
		expect(observed).toEqual({ stillRegistered: "The later agent", saysFinished: true });
	} finally {
		old.resolve("cleanup");
		broker.release();
		await killing.catch(() => undefined);
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

/**
 * A kill of two ids selects both as it starts: while the first id's agent abort is awaited, the second id's selected
 * job settles and is evicted and a later job of the same conversation takes the id. The kill aborts the first agent
 * once and leaves the later job running, saying another job took the id.
 */
it("a two-id kill leaves a later job that took the second id while the first id's agent abort was awaited", async () => {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	const main = await parentSession(manager, "owner of two ids");
	const abortGate = Promise.withResolvers<void>();
	const first = runningSub(manager, "FirstAgent", abortGate.promise);
	const old = Promise.withResolvers<string>();
	const later = Promise.withResolvers<string>();
	let laterSignal: AbortSignal | undefined;
	const second = manager.register("task", "selected second work", () => old.promise, {
		id: "second-id",
		ownerId: parent,
		ownerInstanceId: main.instanceId,
	});
	const row = manager.getJob(second)!;
	const killing = executeCancel(ownerToolSession(main, manager), manager, parent, ["FirstAgent", second]);
	try {
		await withTimeout(first.entered.promise, 3_000, "the kill did not reach the first id's abort");
		old.resolve("selected work ended");
		await row.promise;
		manager.evictCompletedJobs({ ownerId: parent });
		expect(manager.getJob(second)).toBeUndefined();
		const laterId = manager.register(
			"task",
			"later work of the same conversation",
			ctx => {
				laterSignal = ctx.signal;
				return later.promise;
			},
			{ id: second, ownerId: parent, ownerInstanceId: main.instanceId },
		);
		expect(laterId).toBe(second);
		abortGate.resolve();
		const killed = textOf(await withTimeout(killing, 5_000, "the kill did not finish"));
		const observed = {
			firstAborts: first.aborts(),
			laterStopped: laterSignal?.aborted,
			laterStatus: manager.getJob(second)?.status,
			saysReplaced: killed.includes("another job took that id"),
		};
		console.log(`two-id kill: ${JSON.stringify({ ...observed, killed })}`);
		expect(observed).toEqual({ firstAborts: 1, laterStopped: false, laterStatus: "running", saysReplaced: true });
	} finally {
		abortGate.resolve();
		old.resolve("cleanup");
		later.resolve("cleanup");
		await killing.catch(() => undefined);
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);

/**
 * A kill of a running agent that had no job as the kill started still stops that agent when the agent's own turn job
 * registers under its id during the broker lookup (the task executor's wake job: `id` and `agentId` are the agent's):
 * that job runs the agent the kill selected, in the session instance it selected.
 */
it("a broker-paused kill of a jobless agent stops it when its own turn job registers meanwhile", async () => {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	const main = await parentSession(manager, "owner killing an agent");
	const agentId = "JoblessAgent";
	const agent = runningSub(manager, agentId);
	const session = { ...ownerToolSession(main, manager), settings: Settings.isolated({ "launch.enabled": true }) };
	const broker = pausedBroker();
	const turn = Promise.withResolvers<string>();
	let turnSignal: AbortSignal | undefined;
	expect(manager.getJob(agentId)).toBeUndefined();
	const killing = new ProcProtocolHandler().write(parseInternalUrl(`proc://${agentId}/kill`), "", { session });
	try {
		await withTimeout(broker.entered.promise, 3_000, "the kill did not reach the broker lookup");
		const jobId = manager.register(
			"task",
			agentId,
			ctx => {
				turnSignal = ctx.signal;
				return turn.promise;
			},
			{ id: agentId, agentId, ownerId: parent, ownerInstanceId: main.instanceId },
		);
		expect(jobId).toBe(agentId);
		broker.release();
		const killed = textOf(await withTimeout(killing, 5_000, "the kill did not finish"));
		const observed = {
			agentStopped: turnSignal?.aborted === true || agent.aborts() > 0,
			saysReplaced: killed.includes("another job took that id"),
		};
		console.log(`jobless agent kill: ${JSON.stringify({ ...observed, killed })}`);
		expect(observed).toEqual({ agentStopped: true, saysReplaced: false });
	} finally {
		broker.release();
		turn.resolve("cleanup");
		await killing.catch(() => undefined);
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 15_000);
