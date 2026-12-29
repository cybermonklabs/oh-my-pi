/**
 * A session switch captures the outgoing session's async jobs and resources before its hooks run and retires exactly
 * those at the commit: job registrations, completion handles, judgment batches (see
 * `test/eval/judgment-batch-bridge.test.ts`) and work pools. A job id names a row only until the row is evicted, after
 * which a hook's job may take it; each case here checks that nothing captured reaches, or is touched through, a later
 * job or resource of the same owner, and names the mutation of the code it fails on.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { scheduler } from "node:timers/promises";
import { AsyncJobManager, type AsyncJobManagerOptions, type AsyncJobRegisterOptions } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import {
	getCompletionHandle,
	listCompletionHandles,
	releaseCompletionHandles,
	releaseCompletionHandlesById,
	retainCompletionHandle,
} from "../src/eval/completion-bridge";
import type { EffectiveSubagentPolicy } from "../src/task/structured-subagent";
import { WorkPoolRegistry } from "../src/task/workpool";
import type { ToolSession } from "../src/tools";

const OWNER = "Main";

const managers: AsyncJobManager[] = [];

function newManager(options: AsyncJobManagerOptions = {}): AsyncJobManager {
	const manager = new AsyncJobManager({ retentionMs: 60_000, ...options });
	managers.push(manager);
	return manager;
}

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 200 });
	releaseCompletionHandles(OWNER);
	releaseCompletionHandles("Other");
	WorkPoolRegistry.resetForTests();
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await scheduler.yield();
	}
}

function registrationOf(manager: AsyncJobManager, id: string): string {
	const registration = manager.getJob(id)?.registration;
	if (registration === undefined) throw new Error(`no registration on row ${id}`);
	return registration;
}

/**
 * A running job whose body ends when `finish` is called, or rejects with the abort reason once `onAbort` (called
 * inside the abort) returned.
 */
function heldJob(manager: AsyncJobManager, label: string, options: AsyncJobRegisterOptions = {}, onAbort?: () => void) {
	const finish = Promise.withResolvers<string>();
	const id = manager.register(
		"bash",
		label,
		({ signal }) => {
			signal.addEventListener(
				"abort",
				() => {
					onAbort?.();
					finish.reject(signal.reason);
				},
				{ once: true },
			);
			return finish.promise;
		},
		{ ownerId: OWNER, ...options },
	);
	return { id, finish: (text: string) => finish.resolve(text) };
}

interface Delivered {
	jobId: string;
	text: string;
	registration: string | undefined;
	status: string | undefined;
}

/**
 * The owner's sink. While `refusing` it throws, so a result waits in the retry queue (about half a second); while a
 * call's gate is held its receipt stays parked, as a busy session's yield-queue receipt does.
 */
function ownerSink(manager: AsyncJobManager, options: { refusing?: boolean; holding?: boolean } = {}) {
	const state = { refusing: options.refusing === true, holding: options.holding === true, refusals: 0 };
	const delivered: Delivered[] = [];
	const gates: PromiseWithResolvers<void>[] = [];
	manager.registerDeliverySink(OWNER, async (jobId, text, job) => {
		if (state.refusing) {
			state.refusals += 1;
			throw new Error("owner busy");
		}
		delivered.push({ jobId, text, registration: job?.registration, status: job?.status });
		if (!state.holding) return;
		const gate = Promise.withResolvers<void>();
		gates.push(gate);
		await gate.promise;
	});
	return { state, delivered, gates };
}

describe("async job registrations", () => {
	test("each register and publishCompleted mints its own registration, another one for an id reused after eviction", async () => {
		// Fails when the registration is the job id (the reused id would share it) or is not minted.
		const manager = newManager();
		manager.registerDeliverySink(OWNER, () => {});
		const first = manager.register("bash", "first", async () => "one", { id: "job", ownerId: OWNER });
		const firstRegistration = registrationOf(manager, first);
		await manager.getJob(first)?.promise;
		expect(manager.evictCompletedJobs({ ownerId: OWNER })).toBe(1);
		const reused = manager.register("bash", "again", async () => "two", { id: "job", ownerId: OWNER });
		const published = manager.publishCompleted("task", "published", { text: "three" }, { ownerId: OWNER });

		expect(reused).toBe(first);
		const registrations = [firstRegistration, registrationOf(manager, reused), registrationOf(manager, published)];
		expect(new Set(registrations).size).toBe(3);
		expect(registrations).not.toContain("job");
	});

	test("retiring drops a queued result before the sink and cancels a running row, marking before the cancel", async () => {
		// Fails when retirement keeps the queued result (it is delivered), cancels nothing, marks the registration
		// only after cancelling (the abort listener sees it live), or drops the owner's other results.
		const manager = newManager();
		const sink = ownerSink(manager, { refusing: true });
		const outgoing = manager.register("bash", "outgoing", async () => "outgoing result", { ownerId: OWNER });
		const kept = manager.register("bash", "hook", async () => "hook result", { ownerId: OWNER });
		let retiredAtAbort: boolean | undefined;
		const running = heldJob(manager, "outgoing running", {}, () => {
			retiredAtAbort = manager.isRegistrationRetired(runningRegistration);
		}).id;
		// Read by the abort listener, which runs only once the retirement below cancels the job.
		const runningRegistration = registrationOf(manager, running);
		const outgoingRegistration = registrationOf(manager, outgoing);
		const keptRegistration = registrationOf(manager, kept);
		await Promise.all([manager.getJob(outgoing)?.promise, manager.getJob(kept)?.promise]);
		await waitForCondition(() => sink.state.refusals === 2);
		await scheduler.yield();
		expect(manager.getDeliveryState({ ownerId: OWNER }).pendingJobIds.sort()).toEqual([outgoing, kept].sort());

		manager.retireRegistrations(
			[
				{ id: outgoing, registration: outgoingRegistration },
				{ id: running, registration: runningRegistration },
			],
			OWNER,
			"switch",
		);

		const runningRow = manager.getJob(running);
		expect({
			outgoingRow: manager.getJob(outgoing),
			outgoingPending: manager.isDeliveryPending(outgoing),
			runningStatus: runningRow?.status,
			abortReason: runningRow?.abortController.signal.reason,
			retiredAtAbort,
			// The outgoing registration is forgotten at once: its row is evicted and its queued result dropped, so
			// nothing carries it. The running row still does.
			retired: [outgoingRegistration, runningRegistration, keptRegistration].map(registration =>
				manager.isRegistrationRetired(registration),
			),
			pending: manager.getDeliveryState({ ownerId: OWNER }).pendingJobIds,
		}).toEqual({
			outgoingRow: undefined,
			outgoingPending: false,
			runningStatus: "cancelled",
			abortReason: "switch",
			retiredAtAbort: true,
			retired: [false, true, false],
			pending: [kept],
		});
		await runningRow?.promise;

		sink.state.refusing = false;
		expect(await manager.drainDeliveries({ timeoutMs: 5_000, filter: { ownerId: OWNER } })).toBe(true);
		expect(sink.delivered).toEqual([
			{ jobId: kept, text: "hook result", registration: keptRegistration, status: "completed" },
		]);
	});

	test("an outgoing result whose row retention evicted is captured and retired, and a hook job reusing its id delivers alone", async () => {
		// The v5 probe. Fails when the capture reads rows only (the evicted row's queued result is missed and lands),
		// when retirement cancels or evicts by id (the hook's running job under the same id is cancelled), when a
		// retired registration's queued result still reaches the sink, or when the retirement keeps a registration
		// whose last carrier it dropped itself (no prune right after the queue removal: the count stays 1).
		const manager = newManager({ retentionMs: 20 });
		const sink = ownerSink(manager, { refusing: true });
		const outgoing = manager.register("bash", "outgoing", async () => "outgoing result", {
			id: "job",
			ownerId: OWNER,
		});
		const outgoingRegistration = registrationOf(manager, outgoing);
		await manager.getJob(outgoing)?.promise;
		await waitForCondition(() => manager.getJob(outgoing) === undefined);
		expect(manager.isDeliveryPending(outgoing)).toBe(true);

		const captured = manager.getOwnedRegistrations(OWNER);
		expect(captured).toEqual([{ id: "job", registration: outgoingRegistration }]);

		const hook = heldJob(manager, "hook", { id: "job" });
		expect(hook.id).toBe("job");
		const hookRegistration = registrationOf(manager, hook.id);
		manager.retireRegistrations(captured, OWNER, "switch");
		expect(manager.getJob(hook.id)?.status).toBe("running");
		expect(manager.isRegistrationRetired(hookRegistration)).toBe(false);
		// The queued retry outlived its row and the retirement dropped it: nothing carries the registration any more,
		// so it is not kept.
		expect({
			outgoing: manager.isRegistrationRetired(outgoingRegistration),
			kept: manager.retiredRegistrationCount,
		}).toEqual({ outgoing: false, kept: 0 });

		sink.state.refusing = false;
		hook.finish("hook result");
		await manager.getJob(hook.id)?.promise;
		expect(await manager.drainDeliveries({ timeoutMs: 5_000, filter: { ownerId: OWNER } })).toBe(true);
		expect(sink.delivered).toEqual([
			{ jobId: "job", text: "hook result", registration: hookRegistration, status: "completed" },
		]);
	});

	test("an earlier job's receipt settling leaves a later job under its id unconsumed until the later receipt settles", async () => {
		// The v6 probe. Fails when what follows a sink's return consumes (or schedules the eviction of) the row
		// now under the delivery's id whatever its registration.
		const manager = newManager();
		const sink = ownerSink(manager, { holding: true });
		const earlier = manager.register("bash", "earlier", async () => "earlier result", {
			id: "job",
			ownerId: OWNER,
		});
		await manager.getJob(earlier)?.promise;
		await waitForCondition(() => sink.gates.length === 1);
		// The earlier row goes while its receipt is still parked; a later job takes the id.
		expect(manager.evictCompletedJobs({ ownerId: OWNER })).toBe(1);
		const later = manager.register("bash", "later", async () => "later result", { id: "job", ownerId: OWNER });
		const laterRegistration = registrationOf(manager, later);
		await manager.getJob(later)?.promise;
		await waitForCondition(() => sink.gates.length === 2);
		expect(sink.delivered[1]?.registration).toBe(laterRegistration);
		expect(sink.delivered[0]?.registration).not.toBe(laterRegistration);

		sink.gates[0]?.resolve();
		await waitForCondition(() => manager.getDeliveryState({ ownerId: OWNER }).queued === 1);
		expect({
			consumed: manager.isJobResultConsumed(later),
			row: manager.getJob(later)?.registration,
		}).toEqual({ consumed: false, row: laterRegistration });

		sink.gates[1]?.resolve();
		await waitForCondition(() => manager.isJobResultConsumed(later));
		expect(manager.getJob(later)?.registration).toBe(laterRegistration);
	});

	test("a job not retired keeps delivering: its retried result reaches the sink as its own after a later job took its id", async () => {
		// Fails when retirement drops the owner's results beyond the refs given, or when a retried result's sink is
		// handed the row now under its id (the later, running job) instead of its own registration's snapshot.
		const manager = newManager({ retentionMs: 20 });
		const sink = ownerSink(manager, { refusing: true });
		const unrelated = manager.publishCompleted("task", "unrelated", { text: "unrelated result" }, { ownerId: OWNER });
		const unrelatedRegistration = registrationOf(manager, unrelated);
		const kept = manager.register("bash", "kept", async () => "kept result", { id: "job", ownerId: OWNER });
		const keptRegistration = registrationOf(manager, kept);
		await manager.getJob(kept)?.promise;
		await waitForCondition(() => manager.getJob(kept) === undefined && sink.state.refusals === 2);
		const later = heldJob(manager, "later", { id: "job" });
		expect(later.id).toBe("job");

		manager.retireRegistrations([{ id: unrelated, registration: unrelatedRegistration }], OWNER);
		sink.state.refusing = false;
		await waitForCondition(() => sink.delivered.length === 1);
		expect(sink.delivered).toEqual([
			{ jobId: "job", text: "kept result", registration: keptRegistration, status: "completed" },
		]);
		expect(manager.getJob(later.id)?.status).toBe("running");

		later.finish("later result");
		await manager.getJob(later.id)?.promise;
		expect(await manager.drainDeliveries({ timeoutMs: 5_000, filter: { ownerId: OWNER } })).toBe(true);
		expect(sink.delivered.map(delivery => delivery.text)).toEqual(["kept result", "later result"]);
	});

	test.each([
		["visible", false],
		["silent", true],
	] as const)(
		"a %s replacement send does not suppress its predecessor's ancestor retry",
		async (_visibility, silent) => {
			// The first row naturally expires before retry, while the replacement remains through it.
			const manager = newManager({ retentionMs: 400 });
			const ancestorAttempts: Array<string | undefined> = [];
			const newDeliveries: Array<string | undefined> = [];
			const fail = Promise.withResolvers<void>();
			manager.registerDeliverySink("Sender", () => {
				throw new Error("sender should have handed off");
			});
			manager.registerDeliverySink(
				"Ancestor",
				async (_id, _text, job) => {
					ancestorAttempts.push(job?.registration);
					if (ancestorAttempts.length === 1) throw new Error("retry at the same sink");
				},
				{ instanceId: () => "ancestor-conversation" },
			);
			manager.registerDeliverySink("Replacement", (_id, _text, job) => {
				newDeliveries.push(job?.registration);
			});
			const original = manager.register(
				"message",
				"original send",
				async () => {
					await fail.promise;
					throw new Error("send failed");
				},
				{
					id: "job",
					ownerId: "Sender",
					messageFailureOwners: [{ id: "Ancestor", instanceId: "ancestor-conversation" }],
				},
			);
			const originalRegistration = registrationOf(manager, original);
			manager.cancelAll({ ownerId: "Sender" });
			expect(manager.getJob(original)?.ownerId).toBe("Ancestor");
			fail.resolve();
			await manager.getJob(original)?.promise;
			await waitForCondition(
				() =>
					ancestorAttempts.length === 1 &&
					manager.getDeliveryState({ ownerId: "Ancestor" }).nextRetryAt !== undefined,
			);
			await waitForCondition(() => manager.getJob(original) === undefined);
			const replacement = manager.register(
				"message",
				"replacement send",
				async () => ({ text: "delivered", silent }),
				{ id: original, ownerId: "Replacement" },
			);
			expect(replacement).toBe(original);
			const replacementRegistration = registrationOf(manager, replacement);
			await manager.getJob(replacement)?.promise;
			expect(await manager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			expect({ ancestorAttempts, newDeliveries }).toEqual({
				ancestorAttempts: [originalRegistration, originalRegistration],
				newDeliveries: silent ? [] : [replacementRegistration],
			});
		},
	);

	test("getOwnedRegistrations lists rows (foreground ones too) and in-flight results of the owner, each once", async () => {
		// Fails when the listing reads `getAllJobs` (the foreground row is hidden), leaves out in-flight results
		// (the settled row evicted while its receipt is parked), lists a registration twice, or crosses owners.
		const manager = newManager();
		const sink = ownerSink(manager, { holding: true });
		const foreground = heldJob(manager, "foreground", { foreground: true }).id;
		const settled = manager.register("bash", "settled", async () => "settled result", { ownerId: OWNER });
		heldJob(manager, "other owner", { ownerId: "Other" });
		await manager.getJob(settled)?.promise;
		await waitForCondition(() => sink.gates.length === 1);
		const expected = [
			{ id: foreground, registration: registrationOf(manager, foreground) },
			{ id: settled, registration: registrationOf(manager, settled) },
		];
		// The control: job listings hide the foreground row.
		expect(manager.getAllJobs({ ownerId: OWNER }).map(job => job.id)).toEqual([settled]);
		expect(manager.getOwnedRegistrations(OWNER)).toEqual(expected);

		expect(manager.evictCompletedJobs({ ownerId: OWNER })).toBe(1);
		expect(manager.getOwnedRegistrations(OWNER)).toEqual(expected);

		sink.gates[0]?.resolve();
		// The barrier is that delivery itself: the queued count leaves out a receipt acknowledged in flight.
		await waitForCondition(() => !manager.isDeliveryPending(settled));
		expect(manager.getOwnedRegistrations(OWNER)).toEqual([expected[0]]);
	});

	test("a retired registration is forgotten once no row carries it: a settled row's at once, a running row's after that row settles and is evicted", async () => {
		// Fails when nothing prunes the retired set (the count is 2 after the retirement and both stay retired), or
		// when a row's eviction does not prune (the running job's registration is still kept after its row is gone).
		const manager = newManager({ retentionMs: 250 });
		const settled = manager.register("bash", "settled", async () => "settled result", { ownerId: OWNER });
		// Watched, so its result is not pushed: only its row carries its registration.
		manager.watchJobs([settled]);
		const running = heldJob(manager, "running");
		const refs = [
			{ id: settled, registration: registrationOf(manager, settled) },
			{ id: running.id, registration: registrationOf(manager, running.id) },
		];
		const retired = () => refs.map(ref => manager.isRegistrationRetired(ref.registration));
		await manager.getJob(settled)?.promise;

		manager.retireRegistrations(refs, OWNER, "switch");
		expect({
			settledRow: manager.getJob(settled),
			runningStatus: manager.getJob(running.id)?.status,
			retired: retired(),
			count: manager.retiredRegistrationCount,
		}).toEqual({ settledRow: undefined, runningStatus: "cancelled", retired: [false, true], count: 1 });

		await manager.getJob(running.id)?.promise;
		await waitForCondition(() => manager.getJob(running.id) === undefined);
		expect({ retired: retired(), count: manager.retiredRegistrationCount }).toEqual({
			retired: [false, false],
			count: 0,
		});
	});

	test.each([
		["retired", 60_000],
		["evicted by retention only", 0],
	] as const)(
		"a result its parked delivery still carries is claimed and inspected only while its registration is not retired (%s)",
		async (mode, retentionMs) => {
			// Fails when claim or inspect reads a retired registration's result from the delivery still parked with it
			// (the payload of a conversation left), or refuses a result whose row retention alone evicted.
			const manager = newManager({ retentionMs });
			const sink = ownerSink(manager, { holding: true });
			const marker = "OLD-CLAIM-AFTER-RETIREMENT-8439";
			const id = manager.publishCompleted("task", "pending result", { text: marker }, { ownerId: OWNER });
			await waitForCondition(() => sink.gates.length === 1);
			const ref = manager.getOwnedRegistrations(OWNER).find(owned => owned.id === id);
			if (!ref) throw new Error(`no registration listed for ${id}`);
			if (mode === "retired") manager.retireRegistrations([ref], OWNER, "session changed");
			const claim = manager.claimResult(ref, { route: "snapshot", instanceId: undefined, holdsEntry: undefined });
			const inspected = manager.inspectResult(ref, { instanceId: undefined, holdsEntry: undefined });
			const observed = {
				row: manager.getJob(id) !== undefined,
				retired: manager.isRegistrationRetired(ref.registration),
				parked: manager.isDeliveryPending(id),
				claimed: claim.won,
				inspected: inspected.visible,
			};
			console.log(`${mode}, its receipt parked: ${JSON.stringify(observed)}`);
			for (const gate of sink.gates) gate.resolve();
			expect(observed).toEqual(
				mode === "retired"
					? { row: false, retired: true, parked: true, claimed: false, inspected: false }
					: { row: false, retired: false, parked: true, claimed: true, inspected: true },
			);
		},
	);

	test("a retired registration whose result is parked in flight stays retired until that receipt settles", async () => {
		// Fails when the prune ignores in-flight deliveries (the registration is forgotten while its receipt is still
		// parked, where the owner checks it), or when a delivery leaving flight does not prune (the count stays 1).
		const manager = newManager({ retentionMs: 20 });
		const sink = ownerSink(manager, { holding: true });
		const parked = manager.register("bash", "parked", async () => "parked result", { ownerId: OWNER });
		const registration = registrationOf(manager, parked);
		await manager.getJob(parked)?.promise;
		// Retention evicts the row while the receipt is parked: only the in-flight delivery carries the registration.
		await waitForCondition(() => sink.gates.length === 1 && manager.getJob(parked) === undefined);
		const captured = manager.getOwnedRegistrations(OWNER);
		expect(captured).toEqual([{ id: parked, registration }]);

		manager.retireRegistrations(captured, OWNER, "switch");
		expect({
			retired: manager.isRegistrationRetired(registration),
			count: manager.retiredRegistrationCount,
		}).toEqual({ retired: true, count: 1 });

		sink.gates[0]?.resolve();
		await waitForCondition(() => manager.retiredRegistrationCount === 0);
		expect({ retired: manager.isRegistrationRetired(registration), delivered: sink.delivered.length }).toEqual({
			retired: false,
			delivered: 1,
		});
	});
});

describe("switch-captured resources are released by id", () => {
	test("completion handles: only the listed ones are cancelled and removed", async () => {
		// Fails when the release by id releases the owner's every handle (the hook's goes too) or the listing
		// crosses owners (another session's handle goes).
		const pending = (signal: AbortSignal): Promise<never> => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			return promise;
		};
		const session = (agentId: string) => ({ session: { getAgentId: () => agentId } as unknown as ToolSession });
		const outgoing = retainCompletionHandle("cmp", session(OWNER), pending);
		const other = retainCompletionHandle("cmp", session("Other"), pending);
		const captured = listCompletionHandles(OWNER);
		expect(captured).toEqual([outgoing.id]);
		const outgoingEntry = getCompletionHandle(outgoing.id);
		const hook = retainCompletionHandle("cmp", session(OWNER), pending);

		releaseCompletionHandlesById(captured);

		expect({
			outgoing: getCompletionHandle(outgoing.id),
			outgoingAborted: outgoingEntry?.controller.signal.aborted,
			hookAborted: getCompletionHandle(hook.id)?.controller.signal.aborted,
			otherAborted: getCompletionHandle(other.id)?.controller.signal.aborted,
			listed: listCompletionHandles(OWNER),
		}).toEqual({
			outgoing: undefined,
			outgoingAborted: true,
			hookAborted: false,
			otherAborted: false,
			listed: [hook.id],
		});
	});

	test("work pools: only the listed pools close, and a key never names a later pool of the same name", () => {
		// Fails when the release closes the owner's every pool, the listing crosses owners, or a key is the pool's
		// owner and name (the pool made again under the captured name is closed by a second release).
		WorkPoolRegistry.resetForTests();
		const registry = WorkPoolRegistry.global();
		const session = (agentId: string) =>
			({
				cwd: "/tmp",
				hasUI: false,
				settings: Settings.isolated({}),
				asyncJobManager: newManager(),
				getAgentId: () => agentId,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			}) satisfies ToolSession;
		const policy = {} as EffectiveSubagentPolicy;
		const outgoing = registry.create(session(OWNER), { name: "outgoing", policy });
		const other = registry.create(session("Other"), { name: "outgoing", policy });
		const captured = registry.listOwnerPools(OWNER);
		expect(captured).toHaveLength(1);
		const hook = registry.create(session(OWNER), { name: "hook", policy });

		registry.releasePools(captured);
		expect({
			outgoingClosed: outgoing.closed,
			outgoingListed: registry.get(OWNER, "outgoing"),
			hook: registry.get(OWNER, "hook") === hook && !hook.closed,
			other: registry.get("Other", "outgoing") === other && !other.closed,
		}).toEqual({ outgoingClosed: true, outgoingListed: undefined, hook: true, other: true });

		const remade = registry.create(session(OWNER), { name: "outgoing", policy });
		registry.releasePools(captured);
		expect(registry.get(OWNER, "outgoing") === remade && !remade.closed).toBe(true);
		expect(registry.listOwnerPools(OWNER)).toHaveLength(2);
	});
});
