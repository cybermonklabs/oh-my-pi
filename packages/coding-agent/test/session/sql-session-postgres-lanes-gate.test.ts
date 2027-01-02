/**
 * The order in which `PgLaneGate` hands out the connections of a PostgreSQL
 * pool, and the lane each transaction of the store takes, on
 * fake connections: no server is needed.
 */
import { describe, expect, it } from "bun:test";
import {
	PG_INTERACTIVE_STREAK,
	type PgLane,
	PgLaneGate,
	type PgLaneConnection,
	PgLaneWaitTimeout,
	pgLaneGate,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-lanes";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { type PgOperation, pgTransactionLane } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

interface Fake extends PgLaneConnection<string> {
	releases: number;
	closes: number;
}

function fake(name: string, failRelease = false): Fake {
	const connection: Fake = {
		releases: 0,
		closes: 0,
		unsafe: async query => `${name}:${query}`,
		release() {
			connection.releases++;
			if (failRelease) throw new Error(`release of ${name} failed`);
		},
		async close() {
			connection.closes++;
		},
	};
	return connection;
}

/** A gate whose reservations record the order in which the gate let them reserve. */
function recordingGate(slots: number) {
	const gate = new PgLaneGate(slots);
	const granted: string[] = [];
	const reserve = (name: string, lane: PgLane) =>
		gate.reserve(lane, async () => {
			granted.push(name);
			return fake(name);
		});
	return { gate, granted, reserve };
}

/** One macrotask turn, after which every promise the last step resolved has run its reactions. */
async function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

describe("PgLaneGate", () => {
	it("hands a freed connection to the oldest interactive reservation before older bulk ones", async () => {
		const { gate, granted, reserve } = recordingGate(2);
		const first = await reserve("bulk-1", "bulk");
		const second = await reserve("bulk-2", "bulk");
		const bulk3 = reserve("bulk-3", "bulk");
		const bulk4 = reserve("bulk-4", "bulk");
		const read1 = reserve("read-1", "interactive");
		const read2 = reserve("read-2", "interactive");
		await settle();
		expect(granted).toEqual(["bulk-1", "bulk-2"]);
		expect(gate.held).toBe(2);
		expect([gate.waiting("interactive"), gate.waiting("bulk")]).toEqual([2, 2]);

		await first.release();
		await settle();
		expect(granted).toEqual(["bulk-1", "bulk-2", "read-1"]);
		await second.close();
		await settle();
		expect(granted).toEqual(["bulk-1", "bulk-2", "read-1", "read-2"]);

		await (await read1).release();
		await settle();
		await (await read2).release();
		await settle();
		expect(granted).toEqual(["bulk-1", "bulk-2", "read-1", "read-2", "bulk-3", "bulk-4"]);
		await (await bulk3).release();
		await (await bulk4).release();
		expect(gate.held).toBe(0);
	});

	it(`gives a waiting bulk reservation the slot after ${PG_INTERACTIVE_STREAK} interactive ones in a row, and starts the count again`, async () => {
		const { gate, granted, reserve } = recordingGate(1);
		let holder = await reserve("bulk-0", "bulk");
		const pending = new Map([
			["bulk-1", reserve("bulk-1", "bulk")],
			["bulk-2", reserve("bulk-2", "bulk")],
		]);
		for (let i = 1; i <= PG_INTERACTIVE_STREAK + 2; i++)
			pending.set(`read-${i}`, reserve(`read-${i}`, "interactive"));
		await settle();
		for (let i = 0; i < pending.size; i++) {
			await holder.release();
			await settle();
			const next = pending.get(granted.at(-1) ?? "");
			if (next === undefined) throw new Error(`no reservation waited as ${granted.at(-1)}`);
			holder = await next;
		}
		await holder.release();
		// After bulk-1 the count starts again, so the two reads left go before bulk-2.
		expect(granted).toEqual([
			"bulk-0",
			...Array.from({ length: PG_INTERACTIVE_STREAK }, (_, i) => `read-${i + 1}`),
			"bulk-1",
			`read-${PG_INTERACTIVE_STREAK + 1}`,
			`read-${PG_INTERACTIVE_STREAK + 2}`,
			"bulk-2",
		]);
		expect(gate.held).toBe(0);
	});

	it("counts no streak while no bulk reservation waits", async () => {
		const { granted, reserve } = recordingGate(1);
		let holder = await reserve("read-0", "interactive");
		for (let i = 1; i <= PG_INTERACTIVE_STREAK + 1; i++) {
			const next = reserve(`read-${i}`, "interactive");
			await holder.release();
			holder = await next;
		}
		// The streak ran while nothing bulk waited; a bulk reservation that waits now is not served first.
		const bulk = reserve("bulk-1", "bulk");
		const read = reserve(`read-${PG_INTERACTIVE_STREAK + 2}`, "interactive");
		await settle();
		await holder.release();
		await settle();
		expect(granted.at(-1)).toBe(`read-${PG_INTERACTIVE_STREAK + 2}`);
		await (await read).release();
		await (await bulk).release();
	});

	it("gives each slot back once, on release, on close, on a failed release, and when reserving fails", async () => {
		const gate = new PgLaneGate(1);
		const failing = gate.reserve("bulk", async () => {
			throw new Error("no connection");
		});
		await expect(failing).rejects.toThrow("no connection");
		expect(gate.held).toBe(0);

		const plain = fake("plain");
		const reserved = await gate.reserve("bulk", async () => plain);
		expect(await reserved.unsafe("SELECT 1")).toBe("plain:SELECT 1");
		const behind = gate.reserve("interactive", async () => fake("behind"));
		const behind2 = gate.reserve("interactive", async () => fake("behind-2"));
		await reserved.release();
		await reserved.release();
		await reserved.close();
		expect([plain.releases, plain.closes]).toEqual([2, 1]);
		// One slot came back: `behind` holds it, and `behind-2` still waits.
		await settle();
		expect([gate.held, gate.waiting("interactive")]).toEqual([1, 1]);

		await (await behind).close();
		const throwing = fake("throwing", true);
		const second = await behind2;
		await second.release();
		const third = await gate.reserve("bulk", async () => throwing);
		await expect(third.release()).rejects.toThrow("release of throwing failed");
		expect(gate.held).toBe(0);
	});

	it("fails every waiting reservation at once when reserving fails and no reservation holds a connection", async () => {
		const gate = new PgLaneGate(2);
		// A connection held and given back before: the gate counts no reservation holding one now.
		await (await gate.reserve("bulk", async () => fake("before"))).release();
		const dials = [Promise.withResolvers<Fake>(), Promise.withResolvers<Fake>()];
		const first = gate.reserve("bulk", () => dials[0].promise);
		const second = gate.reserve("interactive", () => dials[1].promise);
		const waiting = [
			gate.reserve("bulk", async () => fake("w1")),
			gate.reserve("interactive", async () => fake("w2")),
		];
		const outcomes = waiting.map(reservation =>
			reservation.then(
				() => "reserved",
				(err: Error) => err.message,
			),
		);
		await settle();
		expect([gate.held, gate.waiting("bulk"), gate.waiting("interactive")]).toEqual([2, 1, 1]);

		dials[0].reject(new Error("server unreachable"));
		await expect(first).rejects.toThrow("server unreachable");
		// As the pool fails its queue once it has no connection: the waiting ones do not dial one slot at a time.
		expect(await Promise.all(outcomes)).toEqual(["server unreachable", "server unreachable"]);
		expect([gate.held, gate.waiting("bulk"), gate.waiting("interactive")]).toEqual([1, 0, 0]);
		dials[1].resolve(fake("late"));
		await (await second).release();
		expect(gate.held).toBe(0);
	});

	it("hands the slot of a failed reservation to the next waiting one while another reservation holds a connection", async () => {
		const gate = new PgLaneGate(2);
		const live = await gate.reserve("bulk", async () => fake("live"));
		const failing = gate.reserve("bulk", async () => {
			throw new Error("one dial failed");
		});
		const next = gate.reserve("interactive", async () => fake("next"));
		await expect(failing).rejects.toThrow("one dial failed");
		await (await next).release();
		await live.release();
		expect(gate.held).toBe(0);
	});

	it("ends a reservation's wait for a slot at its deadline: it leaves the queue holding none, and the slot goes to the next one", async () => {
		const { gate, granted, reserve } = recordingGate(1);
		const holder = await reserve("held", "bulk");
		const timed = gate.reserve(
			"interactive",
			async () => {
				granted.push("timed");
				return fake("timed");
			},
			performance.now() + 50,
		);
		const outcome = timed.then(
			() => "reserved",
			(err: unknown) => (err instanceof PgLaneWaitTimeout ? `timed out (${err.lane})` : String(err)),
		);
		const next = reserve("next", "interactive");
		// Looked for far longer than the deadline: a wait the deadline does not end is still waiting then.
		const answer = await Promise.race([outcome, Bun.sleep(1000).then(() => "still waiting")]);
		expect({ answer, held: gate.held, waiting: gate.waiting("interactive") }).toEqual({
			answer: "timed out (interactive)",
			held: 1,
			waiting: 1,
		});
		await holder.release();
		await (await next).release();
		expect({ granted, held: gate.held }).toEqual({ granted: ["held", "next"], held: 0 });

		// A free slot is given at once, even past the deadline; one given before its deadline is not taken back.
		const free = await gate.reserve("bulk", async () => fake("free"), performance.now() - 1);
		const inTime = gate.reserve("interactive", async () => fake("in-time"), performance.now() + 50);
		await free.release();
		const kept = await inTime;
		await Bun.sleep(100);
		expect(gate.held).toBe(1);
		await kept.release();
		expect(gate.held).toBe(0);
	});

	it("keeps a reservation whose deadline is not finite, or too far for a timer, waiting as one with none until a slot is given back", async () => {
		const gate = new PgLaneGate(1);
		const holder = await gate.reserve("bulk", async () => fake("held"));
		const answers: Record<string, string> = {};
		// A timer set to an infinite time, or more than 2^31 - 1 ms away, fires at once: the wait must not end that way.
		const waitFor = (name: string, deadline: number) =>
			gate
				.reserve("interactive", async () => fake(name), deadline)
				.then(
					connection => {
						answers[name] = "reserved";
						return connection;
					},
					(err: unknown) => {
						answers[name] = String(err);
						return undefined;
					},
				);
		const endless = waitFor("endless", Number.POSITIVE_INFINITY);
		const far = waitFor("far", performance.now() + 2 ** 32);
		await Bun.sleep(100);
		expect({ answers, waiting: gate.waiting("interactive") }).toEqual({ answers: {}, waiting: 2 });
		await holder.release();
		await (await endless)?.release();
		await (await far)?.release();
		expect({ answers, held: gate.held }).toEqual({ answers: { endless: "reserved", far: "reserved" }, held: 0 });
	});

	it("gives no slot to a waiter whose deadline passed before the slot came back, though its timer has not run yet", async () => {
		const { gate, granted, reserve } = recordingGate(1);
		const holder = await reserve("held", "bulk");
		const late = gate
			.reserve(
				"interactive",
				async () => {
					granted.push("late");
					return fake("late");
				},
				performance.now() + 20,
			)
			.then(
				() => "reserved",
				(err: unknown) => (err instanceof PgLaneWaitTimeout ? "timed out" : String(err)),
			);
		const next = reserve("next", "interactive");
		// The event loop is busy past the deadline, and the slot comes back in the same turn, before any timer runs.
		Bun.sleepSync(60);
		await holder.release();
		expect(await late).toBe("timed out");
		await (await next).release();
		expect({ granted, held: gate.held }).toEqual({ granted: ["held", "next"], held: 0 });
	});

	it("is one gate per client, sized by the client's pool, and none for a client that names no pool size", () => {
		const client = { options: { adapter: "postgres", max: 2 } };
		const gate = pgLaneGate(client);
		expect(gate?.slots).toBe(2);
		expect(pgLaneGate(client)).toBe(gate);
		expect(pgLaneGate({ options: { adapter: "postgres", max: 3 } })).not.toBe(gate);
		for (const max of [undefined, 0, -1, 1.5, Number.NaN, "2"]) {
			expect(pgLaneGate({ options: { adapter: "postgres", max } })).toBeUndefined();
		}
		expect(() => new PgLaneGate(0)).toThrow(RangeError);
	});

	it("gives the store's PostgreSQL client, PostgresStoreClient, a gate the size of its pool", async () => {
		// No connection is opened: postgres.js connects on the first query.
		const client = new PostgresStoreClient("postgres://omp:pw@127.0.0.1:1/omp?sslmode=disable", {
			max: 2,
			idleTimeoutSeconds: 20,
		});
		try {
			expect(client.options).toEqual({ adapter: "postgres", max: 2 });
			expect(pgLaneGate(client)?.slots).toBe(2);
		} finally {
			await client.end();
		}
	});
});

describe("pgTransactionLane", () => {
	const writes: Record<PgLane, PgOperation[]> = {
		interactive: ["open", "claim", "heartbeat", "release"],
		bulk: [
			"writeFull",
			"writeFullStream",
			"append",
			"appendBatch",
			"updateSessionTitle",
			"remove",
			"move",
			"leaseSweep",
			"blob.insert",
			"blob.repair",
			"blob.reference",
			"blob.sweep",
			"blob.mark",
			// The wait for a lost write's transaction (`#settleLostWrite`) can hold its connection most of its deadline.
			"settle",
		],
	};
	const reads: PgOperation[] = [
		"open",
		"loadIndex",
		"readFull",
		"readSlices",
		"readHeads",
		"readFrom",
		"readChunks",
		"findPathsById",
		"findPathsNamedFor",
		"findPathsByIdPrefix",
		"claimHolder",
		"blob.sizes",
		"blob.read",
		"blob.wrong",
		"blob.mark",
		"blob.sweep",
		"move",
	];

	it("puts every read and start-up in the interactive lane", () => {
		for (const operation of reads)
			expect([operation, pgTransactionLane(operation, "read")]).toEqual([operation, "interactive"]);
		expect(pgTransactionLane("open", "start-up")).toBe("interactive");
	});

	it("puts the lease's writes in the interactive lane and every other write in the bulk lane", () => {
		for (const lane of ["interactive", "bulk"] as const) {
			for (const operation of writes[lane])
				expect([operation, pgTransactionLane(operation, "write")]).toEqual([operation, lane]);
		}
	});
});
