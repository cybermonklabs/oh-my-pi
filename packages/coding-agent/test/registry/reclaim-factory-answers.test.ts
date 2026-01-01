import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	AgentIdOwnedError,
	AgentLifecycleManager,
	freeAgentIdForSpawn,
	type PersistedSubagentReviverFactory,
	RECLAIM_FACTORY_ANSWER_BOUND_MS,
	ReviverFactoryUnansweredError,
	spawnIdRefusal,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const SPAWN_ELSEWHERE = "spawn under another id, since no user command frees the id of a parked agent";

/** A parked ref restored from disk (a transcript, no adoption), in fresh globals. */
function setup() {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const ref = registry.register({
		id: "Parked",
		displayName: "Parked",
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: "/parked.jsonl",
	});
	return { registry, lifecycle, ref };
}

/** Runs every queued promise callback: a reclaim whose factories await only promises settles inside it. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 100; turn++) await Promise.resolve();
}

/** A reviver no reclaim may call: a reclaim only asks whether one exists. */
const reviver = async () => {
	throw new Error("reclaim must never invoke the returned reviver");
};

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("reclaimDeadCorpse over the factories installed while it asks", () => {
	const cases = [
		{ added: "no factory", expected: { spawnAllowed: true, kept: false, calls: 0 } },
		{ added: "a session's factory that can revive it", expected: { spawnAllowed: false, kept: true, calls: 1 } },
		{ added: "a process-wide factory that can revive it", expected: { spawnAllowed: false, kept: true, calls: 1 } },
		{ added: "a session's factory that finds nothing", expected: { spawnAllowed: true, kept: false, calls: 1 } },
	] as const;
	for (const { added, expected } of cases) {
		it(`frees the id only once every factory installed by then has answered (added during the first answer: ${added})`, async () => {
			// If this regresses, a session that opens while a spawn waits on another factory loses its parked agent's id.
			const { registry, lifecycle, ref } = setup();
			const entered = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<void>();
			lifecycle.addSessionReviverFactory(async () => {
				entered.resolve();
				await answer.promise;
				return undefined;
			}, "the first factory");
			const spawn = freeAgentIdForSpawn(registry, ref.id);
			await entered.promise;
			let calls = 0;
			const late =
				(revives: boolean): PersistedSubagentReviverFactory =>
				async (candidate: AgentRef) => {
					calls++;
					expect(candidate).toBe(ref);
					return revives ? reviver : undefined;
				};
			if (added === "a session's factory that can revive it")
				lifecycle.addSessionReviverFactory(late(true), "the late factory");
			if (added === "a process-wide factory that can revive it")
				lifecycle.setPersistedSubagentReviverFactory(late(true), () => 0);
			if (added === "a session's factory that finds nothing")
				lifecycle.addSessionReviverFactory(late(false), "the late factory");
			answer.resolve();
			expect({ spawnAllowed: await spawn, kept: registry.get(ref.id) === ref, calls }).toEqual(expected);
		});
	}

	it("a concurrent reclaim cannot unregister the replacement already installed under the same id", async () => {
		const { registry, lifecycle, ref } = setup();
		const older = Promise.withResolvers<undefined>();
		const younger = Promise.withResolvers<undefined>();
		let calls = 0;
		lifecycle.addSessionReviverFactory(() => (++calls === 1 ? older.promise : younger.promise), "the factory");
		const first = freeAgentIdForSpawn(registry, ref.id);
		const second = freeAgentIdForSpawn(registry, ref.id);
		expect(calls).toBe(2);
		younger.resolve(undefined);
		expect(await second).toBe(true);
		const replacement = registry.register({
			id: ref.id,
			displayName: ref.id,
			kind: "sub",
			status: "parked",
			session: null,
		});
		older.resolve(undefined);
		expect(await first).toBe(false);
		expect(registry.get(ref.id)).toBe(replacement);
	});

	it("two reclaims racing across the factory awaits unregister the id once", async () => {
		const { registry, lifecycle, ref } = setup();
		const bothIn = Promise.withResolvers<void>();
		let asked = 0;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				asked += 1;
				if (asked >= 2) bothIn.resolve();
				await bothIn.promise;
				return undefined;
			},
			() => 0,
		);
		const answers = await Promise.all([
			lifecycle.reclaimDeadCorpse(ref.id, ref),
			lifecycle.reclaimDeadCorpse(ref.id, ref),
		]);
		expect({
			asked,
			racedWinners: answers.filter(Boolean).length,
			registered: registry.get(ref.id) !== undefined,
		}).toEqual({ asked: 2, racedWinners: 1, registered: false });
	});
});

describe("reclaimDeadCorpse over a factory that does not answer", () => {
	it(`keeps the parked ref and names the silent factory in the spawn's refusal once ${RECLAIM_FACTORY_ANSWER_BOUND_MS} ms pass`, async () => {
		// If this regresses, one factory that never answers holds every spawn of the id, and its launch reservation, forever.
		vi.useFakeTimers();
		const { registry, lifecycle, ref } = setup();
		lifecycle.addSessionReviverFactory(async () => undefined, "the quick factory");
		lifecycle.addSessionReviverFactory(
			() => Promise.withResolvers<undefined>().promise,
			"the reviver factory of ACP session one",
		);
		let refusal: unknown = "pending";
		let reclaimed: unknown = "pending";
		void spawnIdRefusal(registry, ref.id).then(value => {
			refusal = value;
		});
		void lifecycle.reclaimDeadCorpse(ref.id, ref).then(value => {
			reclaimed = value;
		});
		await settle();
		vi.advanceTimersByTime(RECLAIM_FACTORY_ANSWER_BOUND_MS - 1);
		await settle();
		const beforeBound = { refusal, reclaimed };
		vi.advanceTimersByTime(1);
		await settle();
		const error = refusal instanceof Error ? refusal : undefined;
		expect({
			beforeBound,
			reclaimed,
			name: error?.name,
			owned: refusal instanceof AgentIdOwnedError,
			factories: refusal instanceof ReviverFactoryUnansweredError ? refusal.factories : undefined,
			message: error?.message,
			kept: registry.get(ref.id) === ref,
		}).toEqual({
			beforeBound: { refusal: "pending", reclaimed: "pending" },
			reclaimed: false,
			name: "ReviverFactoryUnansweredError",
			owned: true,
			factories: ["the reviver factory of ACP session one"],
			message: `Agent "Parked" is already owned by another session generation: the reviver factory of ACP session one did not answer within 30 s whether the parked agent that holds it can come back; ${SPAWN_ELSEWHERE}.`,
			kept: true,
		});
	});

	it("refuses at once, naming why, when a factory fails, and frees the id when a slow factory finds nothing in time", async () => {
		// The controls: a failure is an answer that comes at once, and the bound does not cut short a factory that answers.
		vi.useFakeTimers();
		const failing = setup();
		failing.lifecycle.addSessionReviverFactory(async () => {
			throw new Error("factory has no answer");
		}, "the failing factory");
		const failed = await spawnIdRefusal(failing.registry, failing.ref.id);
		const failedKept = failing.registry.get(failing.ref.id) === failing.ref;

		const slow = setup();
		const slowAnswer = (): Promise<undefined> =>
			new Promise(resolve => setTimeout(() => resolve(undefined), RECLAIM_FACTORY_ANSWER_BOUND_MS - 1));
		slow.lifecycle.addSessionReviverFactory(slowAnswer, "the slow factory");
		let spawnAllowed: unknown = "pending";
		void freeAgentIdForSpawn(slow.registry, slow.ref.id).then(value => {
			spawnAllowed = value;
		});
		await settle();
		vi.advanceTimersByTime(RECLAIM_FACTORY_ANSWER_BOUND_MS - 1);
		await settle();
		expect({
			failed: failed?.message,
			failedCause: failed?.cause instanceof Error ? failed.cause.message : failed?.cause,
			failedKept,
			spawnAllowed,
			slowKept: slow.registry.get(slow.ref.id) === slow.ref,
		}).toEqual({
			failed: `Agent "Parked" is already owned by another session generation: the failing factory could not tell whether the parked agent that holds it can come back (factory has no answer); ${SPAWN_ELSEWHERE}.`,
			failedCause: "factory has no answer",
			failedKept: true,
			spawnAllowed: true,
			slowKept: false,
		});
	});
});

/** Whether a launch could reserve `id` now: it takes the reservation and gives it back. */
function reservationFree(registry: AgentRegistryApi, id: string): boolean {
	const token = registry.reserveLaunch(id);
	if (token === undefined) return false;
	registry.releaseLaunch(id, token);
	return true;
}

/** A fresh factory that never answers (each registration needs its own, since a reclaim asks each factory once). */
const silentFactory = (): PersistedSubagentReviverFactory => () => Promise.withResolvers<undefined>().promise;

/** The message of `value` when it is an error, else `value` itself. */
function said(value: unknown): unknown {
	return value instanceof Error ? value.message : value;
}

describe("reclaimDeadCorpse within one deadline from its first ask", () => {
	for (const late of [false, true]) {
		it(`refuses at the first ask's deadline, whenever the silent factory joined (it joined during the wait: ${late})`, async () => {
			// If this regresses, a factory that joins late restarts the wait, and the spawn holds the id past its bound.
			vi.useFakeTimers();
			const { registry, lifecycle, ref } = setup();
			const reservation = registry.reserveLaunch(ref.id);
			const first = Promise.withResolvers<undefined>();
			lifecycle.addSessionReviverFactory(() => first.promise, "the first factory");
			let silentCalls = 0;
			const addSilent = () =>
				lifecycle.addSessionReviverFactory(candidate => {
					silentCalls++;
					return silentFactory()(candidate);
				}, "the silent factory");
			if (!late) addSilent();
			let refusal: unknown = "pending";
			void spawnIdRefusal(registry, ref.id).then(value => {
				refusal = value;
				if (reservation !== undefined) registry.releaseLaunch(ref.id, reservation);
			});
			await settle();
			vi.advanceTimersByTime(RECLAIM_FACTORY_ANSWER_BOUND_MS - 1);
			await settle();
			if (late) addSilent();
			first.resolve(undefined);
			await settle();
			const beforeDeadline = said(refusal);
			vi.advanceTimersByTime(1);
			await settle();
			expect({
				beforeDeadline,
				refusal: said(refusal),
				silentCalls,
				released: reservationFree(registry, ref.id),
				kept: registry.get(ref.id) === ref,
			}).toEqual({
				beforeDeadline: "pending",
				refusal: `Agent "Parked" is already owned by another session generation: the silent factory did not answer within 30 s whether the parked agent that holds it can come back; ${SPAWN_ELSEWHERE}.`,
				silentCalls: 1,
				released: true,
				kept: true,
			});
		});
	}

	it("asks a factory installed during the wait at once, and refuses with its reason before the deadline", async () => {
		vi.useFakeTimers();
		const { registry, lifecycle, ref } = setup();
		lifecycle.addSessionReviverFactory(silentFactory(), "the silent factory");
		let refusal: unknown = "pending";
		void spawnIdRefusal(registry, ref.id).then(value => {
			refusal = value;
		});
		await settle();
		vi.advanceTimersByTime(10_000);
		await settle();
		lifecycle.addSessionReviverFactory(async () => reviver, "the late factory");
		await settle();
		const expected = `Agent "Parked" is already owned by another session generation: the late factory can revive the parked agent that holds it; ${SPAWN_ELSEWHERE}.`;
		expect(said(refusal)).toBe(expected);
	});

	it("says from 3 s which factories it waits for, and again when another joins them", async () => {
		vi.useFakeTimers();
		const { registry, lifecycle, ref } = setup();
		lifecycle.addSessionReviverFactory(silentFactory(), "the silent factory");
		const waits: string[] = [];
		void spawnIdRefusal(registry, ref.id, {
			onWait: wait => waits.push(`${wait.agentId}: ${wait.factories.join(", ")} (${wait.boundMs} ms)`),
		});
		await settle();
		vi.advanceTimersByTime(2_999);
		await settle();
		const early = [...waits];
		vi.advanceTimersByTime(2_001);
		await settle();
		lifecycle.addSessionReviverFactory(silentFactory(), "the late silent factory");
		await settle();
		expect({ early, waits }).toEqual({
			early: [],
			waits: [
				"Parked: the silent factory (30000 ms)",
				"Parked: the silent factory, the late silent factory (30000 ms)",
			],
		});
	});

	it("ends the wait at once on the spawn's cancel, and keeps the parked agent when its factory then finds nothing", async () => {
		// If this regresses, a cancelled spawn either holds its reservation to the deadline or frees a parked agent's id
		// after the spawn that asked has gone.
		vi.useFakeTimers();
		const { registry, lifecycle, ref } = setup();
		const answer = Promise.withResolvers<undefined>();
		lifecycle.addSessionReviverFactory(() => answer.promise, "the slow factory");
		const cancel = new AbortController();
		let refusal: unknown = "pending";
		void spawnIdRefusal(registry, ref.id, { signal: cancel.signal }).then(value => {
			refusal = value;
		});
		await settle();
		vi.advanceTimersByTime(1_000);
		cancel.abort();
		await settle();
		const atCancel = said(refusal);
		answer.resolve(undefined);
		await settle();
		expect({ atCancel, kept: registry.get(ref.id) === ref }).toEqual({
			atCancel: `Agent "Parked" is already owned by another session generation: the spawn was cancelled before every reviver factory said whether the parked agent that holds it can come back.`,
			kept: true,
		});
	});
});

describe("reclaimDeadCorpse refuses on a decisive answer at once", () => {
	for (const status of ["revivable", "failed"] as const) {
		for (const besideSilent of [false, true]) {
			it(`refuses at once with the reason of a factory that ${status === "failed" ? "fails" : "can revive it"} (beside a silent one: ${besideSilent})`, async () => {
				// If this regresses, a silent factory holds a refusal another factory already decided, or takes its reason.
				vi.useFakeTimers();
				const { registry, lifecycle, ref } = setup();
				const cause = new Error("the saved model is temporarily unavailable");
				lifecycle.addSessionReviverFactory(async () => {
					if (status === "failed") throw cause;
					return reviver;
				}, "the decisive factory");
				if (besideSilent) lifecycle.addSessionReviverFactory(silentFactory(), "the silent factory");
				let refusal: unknown = "pending";
				void spawnIdRefusal(registry, ref.id).then(value => {
					refusal = value;
				});
				await settle();
				const error = refusal instanceof Error ? refusal : undefined;
				const keptBy =
					status === "failed"
						? "could not tell whether the parked agent that holds it can come back (the saved model is temporarily unavailable)"
						: "can revive the parked agent that holds it";
				expect({
					refusal: said(refusal),
					factorysError: error?.cause === cause,
					kept: registry.get(ref.id) === ref,
				}).toEqual({
					refusal: `Agent "Parked" is already owned by another session generation: the decisive factory ${keptBy}; ${SPAWN_ELSEWHERE}.`,
					factorysError: status === "failed",
					kept: true,
				});
			});
		}
	}

	it("names both the failed factory and the silent one when the deadline passes between the failure and the next look", async () => {
		const startedAt = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
		const { registry, lifecycle, ref } = setup();
		const cause = new Error("the store refused the read");
		const failing = Promise.withResolvers<undefined>();
		lifecycle.addSessionReviverFactory(() => failing.promise, "the failing factory");
		lifecycle.addSessionReviverFactory(silentFactory(), "the silent factory");
		const refusal = spawnIdRefusal(registry, ref.id);
		await settle();
		// The failure lands 1 ms before the deadline; the reclaim's next look, one turn later, reads the deadline.
		clock.mockReturnValue(startedAt + RECLAIM_FACTORY_ANSWER_BOUND_MS - 1);
		failing.promise.catch(() => clock.mockReturnValue(startedAt + RECLAIM_FACTORY_ANSWER_BOUND_MS));
		failing.reject(cause);
		const error = await refusal;
		expect({ name: error?.name, refusal: said(error), factorysError: error?.cause === cause }).toEqual({
			name: "Error",
			refusal: `Agent "Parked" is already owned by another session generation: the failing factory could not tell whether the parked agent that holds it can come back (the store refused the read); the silent factory did not answer within 30 s whether the parked agent that holds it can come back; ${SPAWN_ELSEWHERE}.`,
			factorysError: true,
		});
	});
});

describe("reclaimDeadCorpse judges an answer by the clock at its landing", () => {
	for (const [answer, landsAt] of [
		["none", RECLAIM_FACTORY_ANSWER_BOUND_MS - 1],
		["none", RECLAIM_FACTORY_ANSWER_BOUND_MS],
		["none", RECLAIM_FACTORY_ANSWER_BOUND_MS + 1],
		["failed", RECLAIM_FACTORY_ANSWER_BOUND_MS],
	] as const) {
		it(`takes an answer ${answer} that lands at ${landsAt} ms only before the deadline, whatever runs first`, async () => {
			// If this regresses, an answer that lands after the deadline, ahead of the deadline's own timer, frees the id.
			const startedAt = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
			const { registry, lifecycle, ref } = setup();
			const factory = Promise.withResolvers<undefined>();
			let asks = 0;
			lifecycle.addSessionReviverFactory(() => {
				asks++;
				return factory.promise;
			}, "the transcript reader");
			const verdict = spawnIdRefusal(registry, ref.id);
			await settle();
			const keptBeforeAnswer = registry.get(ref.id) === ref;
			// The clock the reclaim reads moves on, with no turn for the deadline's timer.
			clock.mockReturnValue(startedAt + landsAt);
			if (answer === "none") factory.resolve(undefined);
			else factory.reject(new Error("the store refused the read"));
			const refusal = await verdict;
			const inTime = landsAt < RECLAIM_FACTORY_ANSWER_BOUND_MS;
			expect({
				asks,
				keptBeforeAnswer,
				kept: registry.get(ref.id) === ref,
				timedOut: refusal instanceof ReviverFactoryUnansweredError,
				factories: refusal instanceof ReviverFactoryUnansweredError ? refusal.factories : [],
			}).toEqual({
				asks: 1,
				keptBeforeAnswer: true,
				kept: !inTime,
				timedOut: !inTime,
				factories: inTime ? [] : ["the transcript reader"],
			});
		});
	}
});
