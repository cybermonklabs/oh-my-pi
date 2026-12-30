import { afterEach, expect, it, vi } from "bun:test";
import { ToolCallReceipt } from "@oh-my-pi/pi-agent-core";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { logger } from "@oh-my-pi/pi-utils";
import { type AsyncJob, AsyncJobManager } from "../src/async/job-manager";
import {
	type ResultCustodyLimits,
	type ResultIdentity,
	type ResultOwnerIdentity,
	ResultCustody,
} from "../src/async/result-custody";
import { Settings } from "../src/config/settings";
import { AgentRegistry } from "../src/registry/agent-registry";
import { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
import { SessionManager } from "../src/session/session-manager";
import * as structured from "../src/task/structured-subagent";
import type { AgentDefinition } from "../src/task/types";
import { WorkPool } from "../src/task/workpool";
import type { ToolSession } from "../src/tools";
import { attachTestResultOwner, commitOffer, currentResult } from "./helpers/async-result-owner";

const AGENT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Review the item.",
	source: "bundled",
};

const POLICY = {
	discovery: { agents: [AGENT], projectAgentsDir: null },
	agentName: AGENT.name,
	agent: AGENT,
	effectiveAgent: AGENT,
	structured: true,
	schema: { schema: undefined, source: "none", mode: "permissive", outputSchemaOverridesAgent: false },
	planMode: false,
	isIsolated: false,
	mergeMode: "patch",
	applyChanges: true,
	enableLsp: false,
	enableIrc: false,
} satisfies structured.EffectiveSubagentPolicy;

const fixtures: { manager: AsyncJobManager; holder: ResultCustody; transcript: SessionManager; release(): void }[] = [];

afterEach(async () => {
	for (const fixture of fixtures.splice(0)) {
		fixture.manager.cancelAll();
		fixture.release();
		await fixture.manager.dispose();
		await fixture.holder.close();
		await fixture.transcript.close();
	}
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function until(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 1_000; attempt++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error("Pool fixture did not reach its checkpoint");
}

function poolFixture(name: string, outputs: string[], overrides: Partial<ResultCustodyLimits> = {}) {
	const limits = { count: 100, bytes: 100_000, resultBytes: 10_000, ...overrides };
	const holder = new ResultCustody(limits);
	vi.spyOn(ResultCustody, "global").mockReturnValue(holder);
	const manager = new AsyncJobManager({ maxRunningJobs: 0, retentionMs: 60_000 });
	const delivered: { id: string; text: string; job: AsyncJob }[] = [];
	const binding = attachTestResultOwner(manager, "Main", (id, text, job, receipt) => {
		const outcome = commitOffer(manager, receipt);
		if (outcome.kind === "adopted") delivered.push({ id, text, job });
		return outcome;
	});
	const transcript = SessionManager.inMemory();
	const session = {
		cwd: transcript.getCwd(),
		hasUI: false,
		settings: Settings.isolated({ "task.maxConcurrency": outputs.length, "eval.workpool.freshAgents": true }),
		asyncJobManager: manager,
		getAgentId: () => binding.owner.agentId,
		captureResultOwnerBinding: () => binding,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		sessionManager: transcript,
	} satisfies ToolSession;
	const pool = new WorkPool(session, { name, policy: POLICY });
	const work = outputs.map(() => Promise.withResolvers<void>());
	fixtures.push({ manager, holder, transcript, release: () => work.forEach(gate => gate.resolve()) });
	vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
		const item = request.workPoolYieldItems?.[0]?.id;
		const index = Number(item?.split("#")[1]) - 1;
		const gate = work[index];
		const output = outputs[index];
		const id = request.identity?.id;
		if (!gate || output === undefined || !id) throw new Error(`Unexpected fixture worker ${item}`);
		await gate.promise;
		const result: SingleResult = {
			index,
			id,
			agent: AGENT.name,
			agentSource: "bundled",
			task: request.assignment,
			exitCode: 0,
			output,
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 1,
			requests: 1,
		};
		return {
			result,
			policy: POLICY,
			mergeSummary: "",
			changesApplied: null,
			artifactsDir: session.cwd,
			temporaryArtifacts: true,
		};
	});
	return {
		pool,
		session,
		manager,
		holder,
		binding,
		limits,
		delivered,
		start: () => pool.push(outputs.map((_, index) => `Review item ${index + 1}`)),
		finish: async ({ drain = true } = {}) => {
			work.forEach(gate => gate.resolve());
			await currentResult(manager, name).promise;
			if (drain) expect(await manager.drainDeliveries({ timeoutMs: 500 })).toBe(true);
		},
		completeBatch: async (index: number) => {
			await until(() => pool.batches[index]?.settled !== undefined);
			const batch = pool.batches[index]!;
			work[index]!.resolve();
			await batch.settled;
			return currentResult(manager, batch.jobId);
		},
	};
}

interface PoolFixture {
	readonly pool: WorkPool;
	readonly manager: AsyncJobManager;
	readonly holder: ResultCustody;
}

// Intervene at the holder boundary after the real claim has taken custody.
function onDrainClaim(fixture: PoolFixture, afterClaim: (member: ResultIdentity) => void) {
	const { holder } = fixture;
	const claim = holder.claim.bind(holder);
	vi.spyOn(holder, "claim").mockImplementation((...args: Parameters<ResultCustody["claim"]>) => {
		const result = claim(...args);
		const [, member, receiver] = args;
		if (result && receiver === "workpool:drain") afterClaim(member);
		return result;
	});
}

function atAggregateSettlement(fixture: PoolFixture) {
	const { manager, holder, pool } = fixture;
	let snapshot: Array<{ state: string | undefined; watched: boolean }> | undefined;
	manager.onJobSettled(() => {
		if (snapshot || manager.getJob(pool.name)?.status === "running") return;
		if (pool.batches.some(batch => batch.identity && manager.getJob(batch.jobId)?.status === "running")) return;
		snapshot = pool.batches.flatMap(({ identity }) =>
			identity
				? [{ state: manager.getResultCustodyState(identity)?.kind, watched: holder.isWatched(identity) }]
				: [],
		);
	});
	return () => snapshot;
}

it("drain keeps the member claim through a cancelled conversation switch", async () => {
	const fixture = poolFixture("switch-cancelled", ["original pool payload"]);
	const { manager, binding, delivered, pool } = fixture;
	const settlement = atAggregateSettlement(fixture);
	let frozenState: string | undefined;
	onDrainClaim(fixture, member => {
		const cancelSwitch = manager.freezeResultOwner(binding.owner);
		frozenState = manager.getResultCustodyState(member)?.kind;
		cancelSwitch();
		pool.batches[0]!.output = "edited live batch row";
	});
	fixture.start();
	await fixture.finish();

	expect(frozenState).toBe("adopted");
	expect(settlement()).toEqual([{ state: "ended", watched: false }]);
	expect(delivered.map(result => result.id)).toEqual([pool.name]);
	expect(delivered[0]?.text).toContain("original pool payload");
	expect(delivered[0]?.text).not.toContain("edited live batch row");
});

it("the aggregate settlement observer sees a completed member already delivered", async () => {
	const fixture = poolFixture("settle-together", ["atomic member payload"]);
	const settlement = atAggregateSettlement(fixture);
	fixture.start();
	await fixture.finish();

	expect(settlement()).toEqual([{ state: "ended", watched: false }]);
	expect(fixture.delivered.map(result => result.id)).toEqual([fixture.pool.name]);
});

it("cancelling the aggregate after its claim releases the watch before settlement", async () => {
	const fixture = poolFixture("cancel-drain", ["cancelled drain member"]);
	const { manager, pool, delivered } = fixture;
	const settlement = atAggregateSettlement(fixture);
	let cancelled = false;
	onDrainClaim(fixture, () => {
		cancelled = manager.cancel(pool.name);
	});
	fixture.start();
	await fixture.finish();

	expect(cancelled).toBe(true);
	expect(settlement()).toEqual([{ state: "scheduled", watched: false }]);
	expect(delivered.map(({ id }) => id)).toEqual([pool.batches[0]?.jobId]);
	expect(delivered[0]?.text).toContain("cancelled drain member");
});

it("a throw after taking the drain claim admits a failed result and releases the member", async () => {
	const fixture = poolFixture("throw-drain", ["survives failed aggregate"]);
	const { pool, delivered } = fixture;
	const settlement = atAggregateSettlement(fixture);
	onDrainClaim(fixture, () => {
		throw new Error("failure after taking a member claim");
	});
	fixture.start();
	await fixture.finish({ drain: false });

	expect(settlement()).toEqual([{ state: "scheduled", watched: false }]);
	expect(await fixture.manager.drainDeliveries({ timeoutMs: 500 })).toBe(true);
	expect(delivered.map(({ id }) => id).sort()).toEqual([pool.name, pool.batches[0]!.jobId].sort());
	const aggregate = delivered.find(({ id }) => id === pool.name);
	expect(aggregate?.job.status).toBe("failed");
	expect(aggregate?.text).toContain("failure after taking a member claim");
	expect(aggregate?.text).not.toContain("survives failed aggregate");
	expect(aggregate?.job.latestDetails?.agentResults).toBeUndefined();
	expect(delivered.find(({ id }) => id !== pool.name)?.text).toContain("survives failed aggregate");
});

it("changing the prepared aggregate body leaves the original member eligible to push", async () => {
	const fixture = poolFixture("changed-return", ["original member survives"]);
	const { manager, pool, delivered } = fixture;
	const register = manager.register.bind(manager);
	vi.spyOn(manager, "register").mockImplementation((type, label, run, options) =>
		register(
			type,
			label,
			label === pool.name
				? async context => {
						await run(context);
						return "rewritten aggregate body";
					}
				: run,
			options,
		),
	);
	fixture.start();
	await fixture.finish();

	const aggregate = delivered.find(({ id }) => id === pool.name);
	expect(aggregate?.job.status).toBe("failed");
	expect(aggregate?.text).not.toContain("rewritten aggregate body");
	expect(aggregate?.job.latestDetails?.agentResults).toBeUndefined();
	expect(delivered.find(({ id }) => id === pool.batches[0]?.jobId)?.text).toContain("original member survives");
});

it("a 2600-byte record retains a whole member and only its exact restore handover", async () => {
	const first = `ALPHA-BEGIN${"A".repeat(1_480)}ALPHA-END`;
	const second = `BRAVO-BEGIN${"B".repeat(1_480)}BRAVO-END`;
	const fixture = poolFixture("payload-bound", [first, second], { resultBytes: 2_600 });
	const { pool, manager, binding, delivered } = fixture;
	const settlement = atAggregateSettlement(fixture);
	fixture.start();
	const aggregate = currentResult(manager, pool.name);
	manager.watchJobs([aggregate]);
	await fixture.finish();

	const claimed = manager.claim(aggregate, "fixture restore reader", binding.owner);
	if (!claimed) throw new Error("The aggregate is missing from custody");
	const runs = manager.getEvalClaimRuns(claimed.token);
	manager.abandon(claimed.token);
	manager.unwatchJobs([aggregate]);
	expect(await manager.drainDeliveries({ timeoutMs: 500 })).toBe(true);
	const admitted = delivered.find(({ id }) => id === pool.name);
	const [alpha, bravo] = pool.batches;
	if (!alpha?.durableRunId || !bravo) throw new Error("Expected a keyed member and an excluded batch");
	expect(admitted?.text).not.toContain("BRAVO-BEGIN");
	expect(admitted?.text).toContain(first);
	expect(admitted?.text).toContain(`${bravo.jobId}: pending delivery`);
	expect(admitted?.text).not.toContain(`agent://${bravo.agentId}`);
	expect(admitted?.job.latestDetails?.agentResults?.map(result => result.id)).toEqual([alpha.agentId]);
	expect(runs?.map(run => [run.agentId, run.durableRunId])).toEqual([[alpha.agentId, alpha.durableRunId]]);
	expect(settlement()).toEqual([
		{ state: "ended", watched: false },
		{ state: "scheduled", watched: false },
	]);
	expect(delivered.filter(({ id }) => id !== pool.name).map(({ id, text }) => [id, text.includes(second)])).toEqual([
		[bravo.jobId, true],
	]);
});

it("an all-pending pool admits a bounded member-free summary and pushes every member", async () => {
	const outputs = Array.from({ length: 18 }, (_, index) => `fallback member ${index + 1}!`);
	const fixture = poolFixture("all-pending", outputs, { resultBytes: 620 });
	const { pool, delivered } = fixture;
	const settlement = atAggregateSettlement(fixture);
	fixture.start();
	await fixture.finish();

	const aggregate = delivered.find(({ id }) => id === pool.name);
	expect(aggregate?.text.split("\n")).toHaveLength(1);
	expect(aggregate?.text).toContain("18 batches pending delivery");
	expect(aggregate?.text).not.toContain(pool.batches[0]!.jobId);
	expect(aggregate?.job.latestDetails?.agentResults).toBeUndefined();
	expect(settlement()).toEqual(outputs.map(() => ({ state: "scheduled", watched: false })));
	expect(delivered).toHaveLength(outputs.length + 1);
	for (const [index, batch] of pool.batches.entries()) {
		expect(delivered.filter(({ id, text }) => id === batch.jobId && text.includes(outputs[index]!))).toHaveLength(1);
	}
});

it("the retained count charges the aggregate in place of its members", async () => {
	const fixture = poolFixture("count-cap", ["replacement member"], { count: 2 });
	const { manager, binding, pool, delivered } = fixture;
	const unrelated = manager.publishCompleted(
		"task",
		"unrelated",
		{ text: "independent scheduled payload" },
		{
			id: "independent",
			ownerBinding: binding,
		},
	);
	const independent = currentResult(manager, unrelated);
	manager.watchJobs([independent]);
	fixture.start();
	await fixture.finish();

	expect(manager.getResultCustodyState(independent)?.kind).toBe("scheduled");
	manager.unwatchJobs([independent]);
	expect(await manager.drainDeliveries({ timeoutMs: 500 })).toBe(true);
	expect(delivered.map(({ id }) => id).sort()).toEqual([pool.name, unrelated].sort());
	expect(delivered.find(({ id }) => id === unrelated)?.text).toBe("independent scheduled payload");
});

it("when the aggregate alone loses the byte budget its member still pushes unchanged", async () => {
	const original = "byte-cap member retained verbatim";
	const fixture = poolFixture("byte-cap", [original]);
	const { manager, holder, binding, limits, pool, delivered } = fixture;
	const blocker = currentResult(
		manager,
		manager.publishCompleted(
			"task",
			"already adopted",
			{
				text: "P".repeat(2_000),
			},
			{ id: "blocker", ownerBinding: binding },
		),
	);
	const adopted = manager.claim(blocker, "other call", binding.owner);
	if (!adopted) throw new Error("The blocker did not take custody");
	const warning = vi.spyOn(logger, "warn");
	const readActive = holder.active.bind(holder);
	let measured: { count: number; bytes: number } | undefined;
	vi.spyOn(holder, "active").mockImplementation(scope => {
		const records = readActive(scope);
		measured = {
			count: records.length,
			bytes: records.reduce((total, { record }) => total + record.payload.byteLength, 0),
		};
		return records;
	});
	const settlement = atAggregateSettlement(fixture);
	let retained = 0;
	onDrainClaim(fixture, () => {
		manager.getDeliveryState();
		if (measured?.count !== 2) throw new Error("Expected exactly two retained records");
		retained = measured.count;
		limits.bytes = measured.bytes;
	});
	fixture.start();
	// The adopted blocker stays open until after we sample the aggregate's decision.
	await fixture.completeBatch(0);
	await currentResult(manager, pool.name).promise;
	const aggregate = currentResult(manager, pool.name);
	expect(retained).toBe(2);
	expect(manager.getResultCustodyState(aggregate)).toEqual({ kind: "ended", reason: "over-cap" });
	expect(settlement()).toEqual([{ state: "scheduled", watched: false }]);
	expect(warning.mock.calls.filter(([, details]) => details?.resultId === aggregate.resultId)).toHaveLength(1);
	expect(manager.isCurrentClaim(adopted.token)).toBe(true);
	manager.confirm(adopted.token);
	await fixture.finish();
	expect(delivered.map(({ id }) => id)).toEqual([pool.batches[0]?.jobId]);
	expect(delivered[0]?.text).toContain(original);
});

it("the pool cannot take a member watch from a different owner on the same manager", async () => {
	const fixture = poolFixture("owner-scope", ["pool's own member"]);
	const { manager, pool, holder, delivered } = fixture;
	const otherPushes: string[] = [];
	const otherBinding = attachTestResultOwner(manager, "Other", (_id, text, _row, receipt) => {
		const outcome = commitOffer(manager, receipt);
		if (outcome.kind === "adopted") otherPushes.push(text);
		return outcome;
	});
	const other = currentResult(
		manager,
		manager.publishCompleted(
			"task",
			"Other task",
			{ text: "other owner's result" },
			{
				ownerBinding: otherBinding,
			},
		),
	);
	fixture.start();
	const aggregate = currentResult(manager, pool.name);
	expect(manager.watchAggregateMember(aggregate, other)).toBe(false);
	expect(holder.isWatched(other)).toBe(false);
	expect(manager.claimAggregateMember(aggregate, other, otherBinding.owner)).toBeUndefined();
	await fixture.finish();
	expect(otherPushes).toEqual(["other owner's result"]);
	expect(delivered.map(({ id }) => id)).toEqual([pool.name]);
});

it("two overlapping peek calls expose a batch payload under only one call id", async () => {
	const payload = "exclusive peek payload";
	const fixture = poolFixture("overlap-peek", [payload, "still running"]);
	const { pool, session } = fixture;
	fixture.start();
	await fixture.completeBatch(0);
	const owner = new ToolCallReceipt("peek-owner");
	const waiter = new ToolCallReceipt("peek-waiter");
	const first = pool.preparePeek(session, owner);
	const second = pool.preparePeek(session, waiter);
	try {
		const replies = { "peek-owner": first, "peek-waiter": second };
		expect(
			Object.entries(replies)
				.filter(([, reply]) => JSON.stringify(reply.result).includes(payload))
				.map(([id]) => id),
		).toEqual(["peek-owner"]);
		expect(JSON.stringify(second.result)).toContain("pending delivery");
	} finally {
		await owner.discard();
		await waiter.discard();
		first.release?.();
		second.release?.();
	}
});

it("a throw from the second peek claim leaves the first batch scheduled immediately", async () => {
	const fixture = poolFixture("peek-throw", ["first peek payload", "second peek payload", "still running"]);
	const { manager, pool, session } = fixture;
	fixture.start();
	const first = await fixture.completeBatch(0);
	const second = await fixture.completeBatch(1);
	const claim = manager.claim.bind(manager);
	vi.spyOn(manager, "claim").mockImplementation(
		(identity: ResultIdentity, receiver: string, owner: ResultOwnerIdentity) => {
			if (identity.resultId === second.resultId && receiver === "eval:workpool-peek")
				throw new Error("second peek claim failed");
			return claim(identity, receiver, owner);
		},
	);
	const receipt = new ToolCallReceipt("peek-throws");
	try {
		expect(() => pool.preparePeek(session, receipt)).toThrow("second peek claim failed");
		expect(manager.getResultCustodyState(first)?.kind).toBe("scheduled");
	} finally {
		await receipt.discard();
	}
});
