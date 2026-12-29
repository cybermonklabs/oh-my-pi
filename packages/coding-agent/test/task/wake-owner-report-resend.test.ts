/**
 * A marked owner report (`sendUnconfirmedOwnerReport`) that the owner's session refuses because it is changing
 * conversation (`/new`, a switch to another file) is sent again once that change ends: it is never dropped there.
 * The fixtures are wake-owner-report.test.ts's: a real parent AgentSession under the owner's name, a real kept-alive
 * child with the real wake-turn monitor, the real IRC bus. Each row holds the owner's transition at its flush, where
 * the session refuses every IRC message, lets the report land there, then lets the transition end.
 *
 * One row per sender of the marked report: the wake monitor's end-of-turn report (task/executor.ts), the job
 * manager's refused and dead-lettered bound results (`reportUndeliveredOwnerResult`), and a worker's delivery sink
 * that refuses a result bound to another conversation (thread/services/async-jobs-remote.ts), called alone and through
 * main's job manager. Two more rows bound
 * the resend: an owner that is gone gets a logged failure, and a holder that keeps refusing outside a transition
 * stops it.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import {
	conversationOf,
	type OwnerConversation,
	sendUnconfirmedOwnerReport,
} from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type {
	AsyncJobManagerProtocol,
	AsyncJobWire,
	WireDeliverySink,
} from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-protocol";
import { toJobWire } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-remote";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { inspectedResult } from "../helpers/job-result";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-SENT-AGAIN-AFTER-THE-TRANSITION-5120";
const unconfirmed = "It is not a task result of this conversation.";
const refusal = "is no longer the agent session this message was addressed to";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function parentSession(manager: AsyncJobManager, sessionManager?: SessionManager): AgentSession {
	const { live } = rows.session({
		model: rows.sol,
		...(sessionManager ? { sessionManager } : {}),
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return live;
}

const called = (name: string, args: Record<string, unknown> = {}) => ({
	content: [{ type: "toolCall" as const, name, arguments: args }],
});

/** A kept-alive child of `parent`: its wake holds in a tool call until `go`, then yields the marker. */
function yieldingChild(manager: AsyncJobManager, spawner: OwnerConversation | undefined) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name: "hold_step",
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [step, new YieldTool({} as never)],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: (): MockResponse => {
			const call = ++calls;
			if (call === 1) return called(step.name);
			if (call === 2) return called("yield", { data: { result: marker } });
			return { content: ["stop"] };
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
		...(spawner ? { spawner } : {}),
	});
	return { live, ready, go };
}

interface Seen {
	/** Messages that hold the marker as a marked report: an IRC message that says it is no task result here. */
	marked: number;
	/** Every other message that holds the marker. */
	unmarked: number;
}

function seenBy(live: AgentSession): Seen {
	const seen: Seen = { marked: 0, unmarked: 0 };
	for (const message of live.agent.state.messages) {
		const text = JSON.stringify(message);
		if (!text.includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		if (typeof body === "string" && Reflect.get(details!, "wakeRelay") === true && body.includes(unconfirmed)) {
			seen.marked++;
		} else {
			seen.unmarked++;
		}
	}
	return seen;
}

/**
 * The child's sends to the parent as they enter the bus, with their receipts once they have them; `receipt(n)`
 * settles with the receipt of the n-th send (from 0), whenever that send comes.
 */
function sendsToParent() {
	const sends: Array<{ msg: IrcSend; receipt?: IrcDeliveryReceipt }> = [];
	const withMarker: IrcSend[] = [];
	const receipts: Array<PromiseWithResolvers<IrcDeliveryReceipt>> = [];
	const settled = (n: number) => (receipts[n] ??= Promise.withResolvers<IrcDeliveryReceipt>());
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation(async (msg, signal, onKept) => {
		if (msg.body.includes(marker)) withMarker.push(msg);
		if (msg.from !== child || msg.to !== parent) return send(msg, signal, onKept);
		const entry: { msg: IrcSend; receipt?: IrcDeliveryReceipt } = { msg };
		const n = sends.push(entry) - 1;
		entry.receipt = await send(msg, signal, onKept);
		settled(n).resolve(entry.receipt);
		return entry.receipt;
	});
	return {
		sends,
		withMarker,
		receipt: (n: number, what: string) => withTimeout(settled(n).promise, 5_000, what),
		outcomes: () => sends.map(entry => entry.receipt?.outcome ?? "pending"),
	};
}

/** Holds the next flush of `owner`'s session manager: the one `/new` and a switch make inside their instance change. */
function holdFlush(owner: AgentSession) {
	const reached = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const flush = owner.sessionManager.flush.bind(owner.sessionManager);
	let armed = true;
	vi.spyOn(owner.sessionManager, "flush").mockImplementation(async () => {
		if (armed) {
			armed = false;
			reached.resolve();
			await go.promise;
		}
		return flush();
	});
	return {
		reached: () => withTimeout(reached.promise, 3_000, "the transition did not reach its flush"),
		release: () => go.resolve(),
	};
}

async function settle(live: AgentSession, manager: AsyncJobManager, owner: AgentSession): Promise<void> {
	await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
	await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
	await manager.waitForAll();
	await manager.drainDeliveries({ filter: { ownerId: parent } });
	await withTimeout(owner.waitForIdle(), 5_000, "the parent did not finish");
}

async function wakeByProgress(main: AgentSession, ready: Promise<void>): Promise<void> {
	const sent = await IrcBus.global().send({
		from: parent,
		to: child,
		body: "progress for everyone",
		progress: true,
		fromInstance: main.instanceId,
	});
	expect(sent.outcome).toBe("woken");
	await withTimeout(ready, 3_000, "the progress note did not wake the child");
}

it.each(["after", "during"] as const)(
	"delivers the marked report of a spawner-owed unasked yield that lands %s the owner's /new transition",
	async when => {
		const manager = new AsyncJobManager({});
		const main = parentSession(manager);
		const spawner = conversationOf(main);
		const { live, ready, go } = yieldingChild(manager, spawner);
		const toParent = sendsToParent();
		try {
			await wakeByProgress(main, ready.promise);
			if (when === "after") {
				expect(await main.newSession()).toBe(true);
				go.resolve();
				await settle(live, manager, main);
			} else {
				const transition = holdFlush(main);
				const newing = main.newSession();
				await transition.reached();
				expect(main.instanceId).not.toBe(spawner!.instanceId);
				go.resolve();
				// The report lands while the /new still runs: the owner's session refuses it.
				const first = await toParent.receipt(0, "the child sent no report");
				expect(first.error ?? "").toContain(refusal);
				transition.release();
				expect(await newing).toBe(true);
				await toParent.receipt(1, "the refused report was not sent again once the /new ended");
				await settle(live, manager, main);
			}
			const state = { job: manager.getJob(child) ? "registered" : null, atMain: seenBy(main) };
			console.log(`resend /new ${when}: ${JSON.stringify({ ...state, toParent: toParent.outcomes() })}`);
			expect(state.job).toBeNull();
			// Never dropped, and never twice: the marked report reaches the conversation that holds the owner's name.
			expect(state.atMain).toEqual({ marked: 1, unmarked: 0 });
			expect(toParent.sends).toHaveLength(when === "after" ? 1 : 2);
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

it("sends the wake monitor's marked report again once the owner's switch to another file ends", async () => {
	const manager = new AsyncJobManager({});
	const main = parentSession(manager, SessionManager.create(rows.dir, rows.dir));
	const spawner = conversationOf(main);
	const { live, ready, go } = yieldingChild(manager, spawner);
	const toParent = sendsToParent();
	try {
		await wakeByProgress(main, ready.promise);
		const transition = holdFlush(main);
		const switching = main.switchSession(SessionManager.createEmptySessionFile(rows.dir));
		await transition.reached();
		expect(main.instanceId).not.toBe(spawner!.instanceId);
		go.resolve();
		const first = await toParent.receipt(0, "the child sent no report");
		expect(first.error ?? "").toContain(refusal);
		transition.release();
		expect(await switching).toBe(true);
		const second = await toParent.receipt(1, "the refused report was not sent again once the switch ended");
		expect(["injected", "woken"]).toContain(second.outcome);
		await settle(live, manager, main);
		expect(main.instanceId).not.toBe(spawner!.instanceId);
		expect(seenBy(main)).toEqual({ marked: 1, unmarked: 0 });
		expect(toParent.sends).toHaveLength(2);
	} finally {
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

it.each(["refused by the owner's sink", "dead-lettered with no sink"] as const)(
	"sends a bound job result the job manager %s during the owner's /new again once the /new ends",
	async path => {
		const manager = new AsyncJobManager({});
		const main = parentSession(manager);
		const spawner = conversationOf(main)!;
		// The dead letter: a manager where no sink takes deliveries for the owner's name.
		const publisher = path === "refused by the owner's sink" ? manager : new AsyncJobManager({});
		const toParent = sendsToParent();
		const transition = holdFlush(main);
		try {
			const newing = main.newSession();
			await transition.reached();
			expect(main.instanceId).not.toBe(spawner.instanceId);
			const jobId = publisher.publishCompleted(
				"task",
				child,
				{ text: marker },
				{
					id: child,
					agentId: child,
					ownerId: parent,
					ownerInstanceId: spawner.instanceId,
					ownerConversation: spawner,
				},
			);
			const first = await toParent.receipt(0, "the job manager sent no marked report");
			expect(first.error ?? "").toContain(refusal);
			transition.release();
			expect(await newing).toBe(true);
			const second = await toParent.receipt(1, "the refused report was not sent again once the /new ended");
			expect(["injected", "woken"]).toContain(second.outcome);
			await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
			expect(seenBy(main)).toEqual({ marked: 1, unmarked: 0 });
			expect(toParent.sends).toHaveLength(2);
			// The dead letter's manager keeps the row with its result. The owner's own manager drops it at the /new's
			// commit, as it drops every settled job of the conversation the /new leaves (`evictCompletedJobs`).
			if (publisher !== manager) {
				expect(publisher.getJob(jobId)?.status).toBe("completed");
				expect(inspectedResult(publisher, jobId)?.text).toBe(marker);
			}
		} finally {
			transition.release();
			await manager.dispose({ timeoutMs: 1_000 });
			if (publisher !== manager) await publisher.dispose({ timeoutMs: 1_000 });
		}
	},
	20_000,
);

it("reports a result a worker's sink refuses through main's job manager once, and main consumes the job once", async () => {
	const manager = new AsyncJobManager({});
	const main = parentSession(manager);
	const spawner = conversationOf(main)!;
	// Main's manager that holds the job, with the worker's sink registered on it as the async-jobs service does.
	const home = new AsyncJobManager({ consumedResultEvictionMs: 0 });
	const remote = {
		callSync: (method: string, ...args: unknown[]) => {
			if (method === "getJob") {
				const job = home.getJob(args[0] as string);
				return job ? toJobWire(job) : undefined;
			}
			if (method === "isJobResultConsumed") return home.isJobResultConsumed(args[0] as string);
			// As main serves a worker's report: its claim (the worker checked its own branch, so main's check names no
			// entry), and the claim's settling once the report is delivered.
			if (method === "claimResult") {
				const [ref, claimant] = args as [
					Parameters<typeof home.claimResult>[0],
					Omit<Parameters<typeof home.claimResult>[1], "holdsEntry">,
				];
				const claim = home.claimResult(ref, { ...claimant, holdsEntry: undefined });
				return claim.won
					? { won: true, payload: claim.payload, registration: home.getJob(ref.id)?.registration }
					: claim;
			}
			if (method === "settleResultClaim") {
				return home.settleResultClaim(...(args as Parameters<typeof home.settleResultClaim>));
			}
			if (method !== "registerDeliverySink") throw new Error(`unexpected call ${method}`);
			const [ownerId, sink, checked] = args as [string, WireDeliverySink, boolean];
			const unregister = home.registerDeliverySink(
				ownerId,
				(jobId, text, job) => sink(jobId, text, job ? toJobWire(job) : undefined),
				checked ? { instanceCheckedBySink: true } : undefined,
			);
			return async () => unregister();
		},
	} as unknown as RemoteObject<AsyncJobManagerProtocol>;
	const delivered: string[] = [];
	new RemoteAsyncJobManager(remote).registerDeliverySink(parent, (_jobId, text) => void delivered.push(text), {
		instanceId: () => main.instanceId,
	});
	const toParent = sendsToParent();
	const transition = holdFlush(main);
	try {
		const newing = main.newSession();
		await transition.reached();
		expect(main.instanceId).not.toBe(spawner.instanceId);
		const jobId = home.publishCompleted(
			"task",
			child,
			{ text: marker },
			{
				id: child,
				agentId: child,
				ownerId: parent,
				ownerInstanceId: spawner.instanceId,
				ownerConversation: spawner,
			},
		);
		const first = await toParent.receipt(0, "no marked report was sent for the refused result");
		expect(first.error ?? "").toContain(refusal);
		transition.release();
		expect(await newing).toBe(true);
		const second = await toParent.receipt(1, "the refused report was not sent again once the /new ended");
		expect(["injected", "woken"]).toContain(second.outcome);
		await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
		expect(await home.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		await Bun.sleep(20);
		// One marked report, to the owner's name only: its first send and the one resend after the /new. The parent
		// took it once, the sink of the conversation the owner runs now took nothing, and main consumed the job once.
		expect({
			to: toParent.withMarker.map(msg => msg.to),
			atMain: seenBy(main),
			delivered,
			row: home.getJob(jobId),
		}).toEqual({ to: [parent, parent], atMain: { marked: 1, unmarked: 0 }, delivered: [], row: undefined });
	} finally {
		transition.release();
		await manager.dispose({ timeoutMs: 1_000 });
		await home.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

it("sends a result a worker's delivery sink refuses during the owner's /new again once the /new ends", async () => {
	const manager = new AsyncJobManager({});
	const main = parentSession(manager);
	const spawner = conversationOf(main)!;
	// Main's side of the worker's manager: it hands the worker's sink wrapper out, as main would call it, and holds the
	// result's claim, which the worker's report takes before it sends and settles once it is delivered.
	let wrapper: WireDeliverySink | undefined;
	const claims: Array<{ route: string; registration: string | undefined }> = [];
	const settled: boolean[] = [];
	const remote = {
		callSync: (method: string, ...args: unknown[]) => {
			if (method === "claimResult") {
				const [ref, claimant] = args as [{ registration: string | undefined }, { route: string }];
				claims.push({ route: claimant.route, registration: ref.registration });
				return claims.length === 1
					? { won: true, payload: { text: marker }, registration: "worker-row" }
					: { won: false, reason: "reporting" };
			}
			if (method === "settleResultClaim") {
				settled.push(args[1] as boolean);
				return undefined;
			}
			if (method !== "registerDeliverySink") throw new Error(`unexpected call ${method}`);
			wrapper = args[1] as WireDeliverySink;
			return async () => {};
		},
	} as unknown as RemoteObject<AsyncJobManagerProtocol>;
	const worker = new RemoteAsyncJobManager(remote);
	const delivered: string[] = [];
	worker.registerDeliverySink(parent, (_jobId, text) => void delivered.push(text), {
		instanceId: () => main.instanceId,
	});
	const toParent = sendsToParent();
	const transition = holdFlush(main);
	try {
		const newing = main.newSession();
		await transition.reached();
		expect(main.instanceId).not.toBe(spawner.instanceId);
		const row: AsyncJobWire = {
			id: child,
			registration: "worker-row",
			type: "task",
			status: "completed",
			startTime: Date.now(),
			label: child,
			ownerId: parent,
			agentId: child,
			ownerInstanceId: spawner.instanceId,
			ownerConversation: spawner,
			hasWidgetInputs: false,
		};
		await wrapper!(child, marker, row);
		const first = await toParent.receipt(0, "the worker's sink sent no marked report");
		expect(first.error ?? "").toContain(refusal);
		transition.release();
		expect(await newing).toBe(true);
		const second = await toParent.receipt(1, "the refused report was not sent again once the /new ended");
		expect(["injected", "woken"]).toContain(second.outcome);
		await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
		expect(seenBy(main)).toEqual({ marked: 1, unmarked: 0 });
		expect(toParent.sends).toHaveLength(2);
		// The sink of the conversation the owner runs now never took the result.
		expect(delivered).toEqual([]);
		// The report took the result's claim on main once, before its first send, held it across the resend, and
		// settled it as delivered once it arrived.
		expect(claims).toEqual([{ route: "report", registration: "worker-row" }]);
		expect(settled).toEqual([true]);
	} finally {
		transition.release();
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

it("logs a refused report whose owner is gone when its transition ends, and the job keeps its result", async () => {
	const manager = new AsyncJobManager({});
	const main = parentSession(manager);
	const spawner = conversationOf(main)!;
	const toParent = sendsToParent();
	const logged = Promise.withResolvers<Record<string, unknown>>();
	const warn = logger.warn.bind(logger);
	vi.spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === "Unconfirmed owner report not delivered") logged.resolve(context ?? {});
		return warn(message, context);
	});
	const transition = holdFlush(main);
	const newing = main.newSession().catch(() => false);
	try {
		await transition.reached();
		expect(main.instanceId).not.toBe(spawner.instanceId);
		const jobId = manager.publishCompleted(
			"task",
			child,
			{ text: marker },
			{
				id: child,
				agentId: child,
				ownerId: parent,
				ownerInstanceId: spawner.instanceId,
				ownerConversation: spawner,
			},
		);
		const first = await toParent.receipt(0, "the job manager sent no marked report");
		expect(first.error ?? "").toContain(refusal);
		// The owner goes while its /new still runs: its name is no one's, and its session admits nothing more.
		AgentRegistry.global().unregister(parent);
		main.beginDispose();
		const second = await toParent.receipt(1, "the refused report was not sent again once its owner was gone");
		expect(second).toMatchObject({ outcome: "failed" });
		expect(second.error ?? "").toContain("Unknown agent");
		const context = await withTimeout(logged.promise, 3_000, "the failure was not logged");
		expect(context).toMatchObject({ from: child, to: parent, resends: 1 });
		// Given up for good: the owner is told of the loss, and that notice reaches no one either.
		const notice = await toParent.receipt(2, "the owner was not told the report was lost");
		expect(notice).toMatchObject({ outcome: "failed" });
		expect(toParent.sends[2]!.msg.body).toContain(`Job ${jobId} keeps its result`);
		expect(toParent.sends).toHaveLength(3);
		expect(manager.getJob(jobId)?.status).toBe("completed");
		expect(inspectedResult(manager, jobId)?.text).toBe(marker);
	} finally {
		transition.release();
		await newing;
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 20_000);

it("stops sending again to a holder that keeps refusing outside any transition", async () => {
	// A session that refuses every message and reports no transition: the resends must end, not spin.
	let refusals = 0;
	const refusing = {
		instanceId: "refusing-instance",
		deliverIrcMessage: async () => {
			refusals++;
			return "refused" as const;
		},
		waitForIrcAdmission: async () => {},
	};
	AgentRegistry.global().register({
		id: parent,
		kind: "main",
		displayName: parent,
		status: "idle",
		session: refusing as unknown as AgentSession,
	});
	const toParent = sendsToParent();
	const logged = Promise.withResolvers<Record<string, unknown>>();
	const warn = logger.warn.bind(logger);
	vi.spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === "Unconfirmed owner report not delivered") logged.resolve(context ?? {});
		return warn(message, context);
	});
	await withTimeout(sendUnconfirmedOwnerReport(child, parent, marker), 5_000, "the resends did not end");
	const context = await withTimeout(logged.promise, 1_000, "the failure was not logged");
	expect(toParent.sends.length).toBeGreaterThan(1);
	expect(context).toMatchObject({ from: child, to: parent, resends: toParent.sends.length - 1 });
	expect(refusals).toBe(toParent.sends.length);
});
