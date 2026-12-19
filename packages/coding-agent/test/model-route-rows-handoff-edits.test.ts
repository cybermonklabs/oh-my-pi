import { expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import {
	clockAt,
	OPUS_ROUTE,
	SOL_ROUTE,
	routeOf,
	routesOf,
	requestText,
	reply,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-handoff-edits" });

it.each(["clearFollowUp", "clearAll", "withdraw", "interrupt"] as const)(
	"%s during adoption of a parked follow-up preserves the queue decision",
	async action => {
		const start = Date.now();
		clockAt(start);
		rows.registry.suppressSelector(OPUS_ROUTE, start + 60_000);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		rows.onCleanup(() => release.resolve());
		let ended = false;
		let held = false;
		const key = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...args) => {
			if (ended && !held && routeOf(model) === OPUS_ROUTE) {
				held = true;
				entered.resolve();
				await release.promise;
			}
			return key(model, ...args);
		});
		const queued: Promise<unknown>[] = [];
		const released: AgentMessage[] = [];
		const session = rows.session({
			model: rows.opus,
			chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
			answer: model => {
				if (routeOf(model) === SOL_ROUTE) {
					clockAt(start + 60_001);
					queued.push(sendSessionUserInput(session.live, "PARKED-A", { tag: "parked-a", deliverAs: "followUp" }));
					return { content: ["previous task finished"], delayMs: 30 };
				}
				return { content: ["done"] };
			},
		});
		session.live.agent.queuedMessageGate = { claim: () => [], release: messages => released.push(...messages) };
		session.live.agent.subscribe(event => {
			if (event.type === "agent_end" && session.requests.length === 1) ended = true;
		});
		const running = turn(session.live, "ONE-PROMPT");
		let cancellation: Promise<unknown> | undefined;
		try {
			await withTimeout(entered.promise, 3_000, "The continuation did not reach route choice");
			expect(session.live.agent.hasHandedOffQueuedMessages()).toBe(false);
			expect(session.live.agent.hasUndeliveredQueuedMessages()).toBe(true);
			if (action === "clearFollowUp") session.live.agent.clearFollowUpQueue();
			else if (action === "clearAll") session.live.agent.clearAllQueues();
			else if (action === "withdraw") {
				const result = session.live.withdrawQueued(["parked-a"]);
				expect(result.withdrawn).toEqual([]);
				expect(result.taken).toEqual(["parked-a"]);
			} else {
				expect(
					session.live.withdrawQueued(["parked-a"], { forInterrupt: true }).withdrawn.map(input => input.tag),
				).toEqual(["parked-a"]);
				cancellation = session.live.abort();
			}
		} finally {
			release.resolve();
		}
		await settle(running);
		await Promise.all(queued);
		await cancellation;
		await session.live.waitForIdle();
		if (action === "withdraw") {
			expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
			expect(requestText(session.requests[1])).toContain("PARKED-A");
		} else {
			expect(session.requests.some(request => requestText(request).includes("PARKED-A"))).toBe(false);
			expect(JSON.stringify(session.sessionManager.buildSessionContext().messages)).not.toContain("PARKED-A");
			expect({
				routes: routesOf(session.requests),
				released: released.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes("PARKED-A"),
				).length,
			}).toEqual({ routes: [SOL_ROUTE], released: 1 });
		}
	},
);

it("taking back pending B while the continuation adopts parked A leaves A with the run", async () => {
	const start = Date.now();
	clockAt(start);
	rows.registry.suppressSelector(OPUS_ROUTE, start + 60_000);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	rows.onCleanup(() => release.resolve());
	let ended = false;
	let held = false;
	const key = rows.registry.getApiKey.bind(rows.registry);
	vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...args) => {
		if (ended && !held && routeOf(model) === OPUS_ROUTE) {
			held = true;
			entered.resolve();
			await release.promise;
		}
		return key(model, ...args);
	});
	const queued: Promise<unknown>[] = [];
	const released: AgentMessage[] = [];
	const session = rows.session({
		model: rows.opus,
		chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
		answer: model => {
			if (routeOf(model) === SOL_ROUTE) {
				clockAt(start + 60_001);
				queued.push(session.live.followUp("PARKED-A"));
				return { content: ["previous task finished"], delayMs: 30 };
			}
			return { content: ["done"] };
		},
	});
	session.live.agent.queuedMessageGate = { claim: () => [], release: messages => released.push(...messages) };
	session.live.agent.subscribe(event => {
		if (event.type === "agent_end" && session.requests.length === 1) ended = true;
	});
	const running = turn(session.live, "ONE-PROMPT");
	try {
		await withTimeout(entered.promise, 3_000, "The continuation did not reach route choice");
		expect(session.live.agent.hasUndeliveredQueuedMessages()).toBe(true);
		session.live.agent.followUp({ role: "user", content: "PENDING-B", timestamp: Date.now() });
		expect(session.live.takeQueuedMessage("PENDING-B", "followUp")?.text).toBe("PENDING-B");
	} finally {
		release.resolve();
	}
	await settle(running);
	await Promise.all(queued);
	await session.live.waitForIdle();
	expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
	expect(requestText(session.requests[1]).split("PARKED-A").length - 1).toBe(1);
	expect(session.requests.some(request => requestText(request).includes("PENDING-B"))).toBe(false);
	expect(released).toEqual([]);
	expect(session.live.agent.hasQueuedMessages()).toBe(false);
});

it("branchFromBtw clears a genuinely parked batch and releases its claim once before the branch resumes", async () => {
	const start = Date.now();
	clockAt(start);
	rows.registry.suppressSelector(OPUS_ROUTE, start + 60_000);
	let rewriting = false;
	let suppressed = false;
	const skipped = Promise.withResolvers<void>();
	const maintenance = Object.getOwnPropertyDescriptor(SessionMaintenance.prototype, "isRewritingHistory")!;
	const advisors = Object.getOwnPropertyDescriptor(SessionAdvisors.prototype, "autoResumeSuppressed")!;
	Object.defineProperty(SessionMaintenance.prototype, "isRewritingHistory", {
		...maintenance,
		get() {
			return rewriting || maintenance.get!.call(this);
		},
	});
	Object.defineProperty(SessionAdvisors.prototype, "autoResumeSuppressed", {
		...advisors,
		get() {
			return suppressed || advisors.get!.call(this);
		},
	});
	rows.onCleanup(() => {
		Object.defineProperty(SessionMaintenance.prototype, "isRewritingHistory", maintenance);
		Object.defineProperty(SessionAdvisors.prototype, "autoResumeSuppressed", advisors);
	});
	vi.spyOn(logger, "debug").mockImplementation((message, context) => {
		if (message === "agent.continue skipped after scheduling" && context?.source === "model-return") {
			rewriting = false;
			skipped.resolve();
		}
	});
	const released: AgentMessage[] = [];
	const sessionManager = SessionManager.create(rows.dir, rows.dir);
	let queued: Promise<unknown> | undefined;
	const session = rows.session({
		model: rows.opus,
		chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
		sessionManager,
		answer: model => {
			if (routeOf(model) === SOL_ROUTE) {
				clockAt(start + 60_001);
				queued = session.live.followUp("PARKED-FOR-OLD-SESSION");
				return { content: ["previous task finished"], delayMs: 30 };
			}
			return { content: ["fresh reply"] };
		},
	});
	session.live.agent.queuedMessageGate = { claim: () => [], release: messages => released.push(...messages) };
	let ended = false;
	session.live.agent.subscribe(event => {
		if (event.type === "agent_end" && !ended) {
			ended = true;
			rewriting = true;
			suppressed = true;
		}
	});
	await turn(session.live, "OLD-PROMPT");
	await queued;
	await withTimeout(skipped.promise, 3_000, "The original continuation did not skip");
	expect(session.live.agent.hasHandedOffQueuedMessages("followUp")).toBe(true);
	expect(session.live.agent.peekFollowUpQueue()).toEqual([]);
	expect(session.live.isStreaming).toBe(false);
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const oldSession = sessionManager.getSessionId();
	const leaf = sessionManager.getLeafId();
	expect(leaf).toBeDefined();
	const result = await session.live.branchFromBtw(
		"A separate side question",
		reply(rows.opus, "The side answer", 1),
		leaf!,
		oldSession,
	);
	expect(result.cancelled).toBe(false);
	expect(sessionManager.getSessionId()).not.toBe(oldSession);
	expect(session.live.agent.hasQueuedMessages()).toBe(false);
	expect(session.live.agent.hasUndeliveredQueuedMessages()).toBe(false);
	expect(
		released.filter(
			message => message.role === "user" && JSON.stringify(message.content).includes("PARKED-FOR-OLD-SESSION"),
		),
	).toHaveLength(1);
	suppressed = false;
	await turn(session.live, "NEW-BRANCH-PROMPT");
	expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
	expect(requestText(session.requests[1])).not.toContain("PARKED-FOR-OLD-SESSION");
	expect(JSON.stringify(sessionManager.buildSessionContext().messages)).not.toContain("PARKED-FOR-OLD-SESSION");
});
