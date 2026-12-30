/**
 * A real `branch()` that starts while a turn streams changes the session's instance before its delivery epoch. A
 * result bound to the old instance that was queued for the turn's next boundary is then refused by the injection
 * (its claim reads `moved`), in a batch whose other entry is injected. The refused entry's receipt must reject, so
 * its delivery stays pending for its owner: when the transition rolls back, the result reaches that conversation
 * once. A receipt that resolved with the batch would have counted it delivered, and it would reach no one.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "async-result-refused-entry" });
const owner = "RefusedEntryOwner";
const bound = "RESULT-BOUND-TO-THE-OLD-INSTANCE-5521";
const unbound = "RESULT-BOUND-TO-NO-INSTANCE-7734";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** Yields to the event loop until `condition` holds; fails naming `what` when it never does. */
async function until(condition: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 5_000 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve));
	if (!condition()) throw new Error(`never happened: ${what}`);
}

/** How many messages of `live`'s transcript hold `marker`. */
function count(live: AgentSession, marker: string): number {
	return live.agent.state.messages.filter(message => JSON.stringify(message).includes(marker)).length;
}

it("keeps a result the injection refused during a branch pending for its owner", async () => {
	const manager = new AsyncJobManager({});
	const inTool = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const releaseBound = Promise.withResolvers<string>();
	const releaseUnbound = Promise.withResolvers<string>();
	const flushEntered = Promise.withResolvers<void>();
	const flushRelease = Promise.withResolvers<void>();
	let callTool = false;
	const tool: AgentTool = {
		name: "hold_turn",
		label: "hold turn",
		description: "keeps the turn streaming until the row releases it",
		parameters: type({}),
		async execute() {
			inTool.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "released" }] };
		},
	};
	const main = rows.session({
		model: rows.sol,
		tools: [tool],
		extra: { agentId: owner, agentKind: "main", asyncJobManager: manager },
		answer: () => {
			if (!callTool) return { content: ["done"] };
			callTool = false;
			return { content: [{ type: "toolCall", name: tool.name, arguments: {} }] };
		},
	}).live;
	AgentRegistry.global().register({ id: owner, kind: "main", status: "idle", displayName: owner, session: main });
	try {
		await main.prompt("seed for a real branch");
		await main.waitForIdle();
		const seed = main.getUserMessagesForBranching().find(entry => entry.text === "seed for a real branch");
		if (!seed) throw new Error("no seed entry to branch from");
		const original = main.instanceId;
		const boundId = manager.register("task", "bound", () => releaseBound.promise, {
			id: "bound-to-old-instance",
			ownerId: owner,
			ownerInstanceId: original,
		});
		const unboundId = manager.register("task", "unbound", () => releaseUnbound.promise, {
			id: "bound-to-no-instance",
			ownerId: owner,
		});
		callTool = true;
		const prompted = main.prompt("hold the turn").catch(error => String(error));
		await withTimeout(inTool.promise, 3_000, "the turn never reached its tool");
		// The bound result queues for the turn's next boundary while the old instance still runs.
		releaseBound.resolve(bound);
		await manager.getJob(boundId)?.promise;
		await until(() => main.yieldQueue.hasDeliverable("async-result"), "the bound result queued for the boundary");

		// The branch holds at its flush with the new instance in place and the epoch not yet moved.
		const flush = main.sessionManager.flush.bind(main.sessionManager);
		vi.spyOn(main.sessionManager, "flush").mockImplementation(async () => {
			if (!main.instanceChanging) return flush();
			flushEntered.resolve();
			await flushRelease.promise;
			throw new Error("roll the branch back at its held flush");
		});
		const changing = main.branch(seed.entryId).catch(error => String(error));
		await withTimeout(flushEntered.promise, 3_000, "the real branch never reached its flush");
		expect(main.instanceId).not.toBe(original);

		// A result bound to no instance joins the same batch; the tool returns and the boundary injects it.
		releaseUnbound.resolve(unbound);
		await manager.getJob(unboundId)?.promise;
		releaseTool.resolve();
		await until(() => count(main, unbound) > 0, "the boundary injected the unbound result");
		const duringBranch = { bound: count(main, bound), unbound: count(main, unbound) };

		flushRelease.resolve();
		await changing;
		await prompted;
		await main.waitForIdle();
		expect(main.instanceId).toBe(original);
		await manager.drainDeliveries({ timeoutMs: 10_000 });
		await main.waitForIdle();
		const observed = {
			duringBranch,
			after: { bound: count(main, bound), unbound: count(main, unbound) },
			holder: manager.resultClaimHolder(boundId),
		};
		console.log(`refused entry: ${JSON.stringify(observed)}`);
		expect(observed).toEqual({
			duringBranch: { bound: 0, unbound: 1 },
			after: { bound: 1, unbound: 1 },
			holder: "delivered",
		});
	} finally {
		releaseTool.resolve();
		flushRelease.resolve();
		releaseBound.resolve("cleanup");
		releaseUnbound.resolve("cleanup");
		await manager.dispose({ timeoutMs: 1_000 });
	}
}, 30_000);
